import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import {
  idParamsSchema,
  type Notification,
  type NotificationListQuery,
  notificationListQuerySchema,
  type NotificationListResponse,
  type ReadAllNotificationsResponse,
} from '@iok/contracts';
import { SelfService as SelfServiceRoute } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import { ValidatedParams, ValidatedQuery } from '../common/validation/zod-validation.pipe.js';
import { NotificationsService } from './notifications.service.js';

/**
 * Batch 3.5: in-app notifications (API-CONTRACTS §6: "Signed in, linked Person"; P35-17). Any
 * signed-in user, for their own currently linked Person only; the service resolves the link in
 * its transaction and never accepts a Person id.
 */
@Controller('me')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get('notifications')
  @SelfServiceRoute()
  list(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(notificationListQuerySchema) q: NotificationListQuery,
  ): Promise<NotificationListResponse> {
    return this.notifications.list(auth, q);
  }

  @Post('notifications/read-all')
  @HttpCode(200)
  @SelfServiceRoute()
  readAll(@CurrentAuth() auth: AuthContext): Promise<ReadAllNotificationsResponse> {
    return this.notifications.readAll(auth);
  }

  @Post('notifications/:id/read')
  @HttpCode(200)
  @SelfServiceRoute()
  read(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: { id: string },
  ): Promise<Notification> {
    return this.notifications.read(auth, p.id);
  }
}
