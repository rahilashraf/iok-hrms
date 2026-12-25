import { Controller, Get, HttpCode, Patch, Post, Put, Res } from '@nestjs/common';
import {
  type ActivateTemplateRequest,
  activateTemplateRequestSchema,
  type BulkOccurrencesRequest,
  bulkOccurrencesRequestSchema,
  type AwaitingResponse,
  type CreateOverlapAuthorizationRequest,
  createOverlapAuthorizationRequestSchema,
  type OverlapAuthorization,
  type OverlapAuthorizationListQuery,
  overlapAuthorizationListQuerySchema,
  type OverlapAuthorizationListResponse,
  type OverlapListQuery,
  overlapListQuerySchema,
  type OverlapListResponse,
  type RevokeOverlapAuthorizationRequest,
  revokeOverlapAuthorizationRequestSchema,
  type RevokeOverlapAuthorizationResponse,
  type BulkOccurrencesResponse,
  type DiscardChangeRequest,
  discardChangeRequestSchema,
  type Publication,
  type PublicationListQuery,
  publicationListQuerySchema,
  type PublicationListResponse,
  type PublicationPreview,
  type PublicationPreviewQuery,
  publicationPreviewQuerySchema,
  type PublishRequest,
  publishRequestSchema,
  type CancelOccurrenceRequest,
  cancelOccurrenceRequestSchema,
  type CancelTemplateRequest,
  cancelTemplateRequestSchema,
  type CreateOccurrenceRequest,
  createOccurrenceRequestSchema,
  type CreateTemplateRequest,
  createTemplateRequestSchema,
  type EndTemplateRequest,
  endTemplateRequestSchema,
  type ExtendTemplateRequest,
  extendTemplateRequestSchema,
  idParamsSchema,
  type MaterializeResponse,
  type OccurrenceListQuery,
  occurrenceListQuerySchema,
  type OccurrenceListResponse,
  type OccurrenceRevisionsResponse,
  type PutTimetableRequest,
  putTimetableRequestSchema,
  type TimetableQuery,
  timetableQuerySchema,
  type TimetableResponse,
  type TimetableSaveResponse,
  type ScheduleTemplate,
  type ShiftOccurrence,
  type TemplateChangeResponse,
  type TemplateCreatedResponse,
  type TemplateListQuery,
  templateListQuerySchema,
  type TemplateListResponse,
  type UpdateOccurrenceRequest,
  updateOccurrenceRequestSchema,
  type UpdateTemplateRequest,
  updateTemplateRequestSchema,
} from '@iok/contracts';
import type { Response } from 'express';
import { RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import {
  IDEMPOTENCY_REPLAYED_HEADER,
  IdempotencyKeyHeader,
} from '../common/idempotency/idempotency.js';
import type { IdempotentResult } from '../common/idempotency/idempotency.service.js';
import { PreviewRateLimit } from '../common/security/preview-rate-limit.js';
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { OverlapService } from './overlap.service.js';
import { PublicationService } from './publication.service.js';
import { SchedulingService } from './scheduling.service.js';
import { TimetableService } from './timetable.service.js';

type Id = { id: string };

/**
 * Core scheduling (Phase 3, Batch 3.1A; API-CONTRACTS §1–§2).
 *
 * - Reads declare `schedules.read` for a resource; reach (organization, program, supervised
 *   assignments) and age protection are decided in SQL, and hidden records are `404`.
 * - Writes declare `schedules.manage` for a resource; the service requires, inside the
 *   transaction, `schedules.manage` covering the assignment and `workforce.read` covering its
 *   Person. Duties of one's own assignments may be drafted and are marked `self_prepared`
 *   (R6, S39); publishing them is Batch 3.2 and needs a different person.
 * - Batch 3.2: publication (`schedules.publish`), its history and the awaiting-other-publisher
 *   queue, and discarding a pending change (`PublicationService`).
 * - P38C-L2 (Owner decision 2026-12-25): the publication preview is limited per user and per
 *   route ({@link PreviewRateLimit}: `429 RATE_LIMITED` with `Retry-After`); the publication
 *   itself is not.
 */
@Controller('schedules')
export class SchedulesController {
  constructor(
    private readonly scheduling: SchedulingService,
    private readonly timetable: TimetableService,
    private readonly publications: PublicationService,
    private readonly overlapService: OverlapService,
    private readonly previewLimit: PreviewRateLimit,
  ) {}

  // Salah timetable over responsibility slots (Batch 3.1B; R13, S40) ----------

  @Get('series/timetable')
  @RequirePermissionsForResource('schedules.read')
  getTimetable(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(timetableQuerySchema) q: TimetableQuery,
  ): Promise<TimetableResponse> {
    return this.timetable.getTimetable(auth, q);
  }

  @Put('series/timetable')
  @RequirePermissionsForResource('schedules.manage')
  putTimetable(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(putTimetableRequestSchema) body: PutTimetableRequest,
  ): Promise<TimetableSaveResponse> {
    return this.timetable.putTimetable(auth, body);
  }

  // Templates ----------------------------------------------------------------

  @Get('templates')
  @RequirePermissionsForResource('schedules.read')
  listTemplates(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(templateListQuerySchema) q: TemplateListQuery,
  ): Promise<TemplateListResponse> {
    return this.scheduling.listTemplates(auth, q);
  }

  @Get('templates/:id')
  @RequirePermissionsForResource('schedules.read')
  template(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<ScheduleTemplate> {
    return this.scheduling.getTemplate(auth, p.id);
  }

  @Post('templates')
  @RequirePermissionsForResource('schedules.manage')
  async createTemplate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createTemplateRequestSchema) body: CreateTemplateRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TemplateCreatedResponse> {
    return respond(res, await this.scheduling.createTemplate(auth, body, key));
  }

  @Patch('templates/:id')
  @RequirePermissionsForResource('schedules.manage')
  updateTemplate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateTemplateRequestSchema) body: UpdateTemplateRequest,
  ): Promise<TemplateChangeResponse> {
    return this.scheduling.updateTemplate(auth, p.id, body);
  }

  @Post('templates/:id/activate')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  activateTemplate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(activateTemplateRequestSchema) body: ActivateTemplateRequest,
  ): Promise<MaterializeResponse> {
    return this.scheduling.activateTemplate(auth, p.id, body);
  }

  @Post('templates/:id/extend')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  extendTemplate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(extendTemplateRequestSchema) body: ExtendTemplateRequest,
  ): Promise<MaterializeResponse> {
    return this.scheduling.extendTemplate(auth, p.id, body);
  }

  @Post('templates/:id/end')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  endTemplate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(endTemplateRequestSchema) body: EndTemplateRequest,
  ): Promise<TemplateChangeResponse> {
    return this.scheduling.endTemplate(auth, p.id, body);
  }

  @Post('templates/:id/cancel')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  cancelTemplate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(cancelTemplateRequestSchema) body: CancelTemplateRequest,
  ): Promise<TemplateChangeResponse> {
    return this.scheduling.cancelTemplate(auth, p.id, body);
  }

  // Occurrences ----------------------------------------------------------------

  @Get('occurrences')
  @RequirePermissionsForResource('schedules.read')
  listOccurrences(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(occurrenceListQuerySchema) q: OccurrenceListQuery,
  ): Promise<OccurrenceListResponse> {
    return this.scheduling.listOccurrences(auth, q);
  }

  @Post('occurrences')
  @RequirePermissionsForResource('schedules.manage')
  async createOccurrence(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createOccurrenceRequestSchema) body: CreateOccurrenceRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ShiftOccurrence> {
    return respond(res, await this.scheduling.createOccurrence(auth, body, key));
  }

  @Post('occurrences/bulk')
  @RequirePermissionsForResource('schedules.manage')
  async bulkCreateOccurrences(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(bulkOccurrencesRequestSchema) body: BulkOccurrencesRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BulkOccurrencesResponse> {
    return respond(res, await this.scheduling.bulkCreateOccurrences(auth, body, key));
  }

  @Get('occurrences/:id')
  @RequirePermissionsForResource('schedules.read')
  occurrence(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<ShiftOccurrence> {
    return this.scheduling.getOccurrence(auth, p.id);
  }

  @Get('occurrences/:id/revisions')
  @RequirePermissionsForResource('schedules.read')
  occurrenceRevisions(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<OccurrenceRevisionsResponse> {
    return this.scheduling.occurrenceRevisions(auth, p.id);
  }

  @Patch('occurrences/:id')
  @RequirePermissionsForResource('schedules.manage')
  updateOccurrence(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateOccurrenceRequestSchema) body: UpdateOccurrenceRequest,
  ): Promise<ShiftOccurrence> {
    return this.scheduling.updateOccurrence(auth, p.id, body);
  }

  @Post('occurrences/:id/cancel')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  cancelOccurrence(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(cancelOccurrenceRequestSchema) body: CancelOccurrenceRequest,
  ): Promise<ShiftOccurrence> {
    return this.scheduling.cancelOccurrence(auth, p.id, body);
  }

  @Post('occurrences/:id/discard-change')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.manage')
  discardChange(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(discardChangeRequestSchema) body: DiscardChangeRequest,
  ): Promise<ShiftOccurrence> {
    return this.publications.discardChange(auth, p.id, body);
  }

  // Overlaps and overlap authorizations (Batch 3.3; S9, S10, S29) -----------

  @Get('overlaps')
  @RequirePermissionsForResource('schedules.read')
  overlaps(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(overlapListQuerySchema) q: OverlapListQuery,
  ): Promise<OverlapListResponse> {
    return this.overlapService.list(auth, q);
  }

  @Get('overlap-authorizations')
  @RequirePermissionsForResource('schedules.read')
  overlapAuthorizations(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(overlapAuthorizationListQuerySchema) q: OverlapAuthorizationListQuery,
  ): Promise<OverlapAuthorizationListResponse> {
    return this.overlapService.listAuthorizations(auth, q);
  }

  @Post('overlap-authorizations')
  @RequirePermissionsForResource('schedules.approve_overlap')
  async authorizeOverlap(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createOverlapAuthorizationRequestSchema) body: CreateOverlapAuthorizationRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OverlapAuthorization> {
    return respond(res, await this.overlapService.create(auth, body, key));
  }

  @Post('overlap-authorizations/:id/revoke')
  @HttpCode(200)
  @RequirePermissionsForResource('schedules.approve_overlap')
  revokeOverlapAuthorization(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(revokeOverlapAuthorizationRequestSchema) body: RevokeOverlapAuthorizationRequest,
  ): Promise<RevokeOverlapAuthorizationResponse> {
    return this.overlapService.revoke(auth, p.id, body);
  }

  // Publication (Batch 3.2; S7, S8, S10, R6) ----------------------------------

  @Get('publications/preview')
  @RequirePermissionsForResource('schedules.publish')
  publicationPreview(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(publicationPreviewQuerySchema) q: PublicationPreviewQuery,
  ): Promise<PublicationPreview> {
    return this.previewLimit.run(auth, 'publicationPreview', () =>
      this.publications.preview(auth, q),
    );
  }

  @Get('publications/awaiting-other-publisher')
  @RequirePermissionsForResource('schedules.publish')
  awaitingOtherPublisher(@CurrentAuth() auth: AuthContext): Promise<AwaitingResponse> {
    return this.publications.awaiting(auth);
  }

  @Get('publications')
  @RequirePermissionsForResource('schedules.read')
  listPublications(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(publicationListQuerySchema) q: PublicationListQuery,
  ): Promise<PublicationListResponse> {
    return this.publications.list(auth, q);
  }

  @Post('publications')
  @RequirePermissionsForResource('schedules.publish')
  async publish(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(publishRequestSchema) body: PublishRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Publication> {
    return respond(res, await this.publications.publish(auth, body, key));
  }
}

/** Send an idempotent create's status (the original one on replay) and mark replays. */
function respond<T>(res: Response, result: IdempotentResult<T>): T {
  res.status(result.status);
  if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
  return result.body;
}
