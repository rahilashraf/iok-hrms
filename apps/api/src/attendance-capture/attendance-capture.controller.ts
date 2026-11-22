import { Body, Controller, Post, Req, Res } from '@nestjs/common';
import { KIOSK_ROUTES, type KioskCaptureResponse, kioskCaptureRequestSchema } from '@iok/contracts';
import type { Response } from 'express';
import { Public } from '../auth/auth-context.js';
import { AppException } from '../common/errors/app-exception.js';
import { toFieldErrors } from '../common/validation/zod-validation.pipe.js';
import { KioskDeviceAuth, type RawBodyRequest } from '../kiosk/kiosk-device-auth.js';
import { AttendanceCaptureService } from './attendance-capture.service.js';

/**
 * `POST /kiosk/actions` (API-CONTRACTS §3; Batch 4.3A). Device-signed (IOK-KIOSK-V2) with the
 * interaction token bound by its digest and the JSON body — including its idempotency key —
 * bound by the raw-body hash; authenticated before the body is validated. No session cookie.
 */
@Controller('kiosk')
@Public()
export class KioskCaptureController {
  constructor(
    private readonly auth: KioskDeviceAuth,
    private readonly capture: AttendanceCaptureService,
  ) {}

  @Post('actions')
  async actions(
    @Req() req: RawBodyRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KioskCaptureResponse> {
    const { ctx, interactionToken } = await this.auth.authenticateWithInteraction(
      req,
      KIOSK_ROUTES.actions,
      { body: 'json' },
    );
    const parsed = kioskCaptureRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new AppException('VALIDATION_FAILED', { errors: toFieldErrors('body', parsed.error) });
    }
    const outcome = await this.capture.capture(ctx, interactionToken, parsed.data);
    res.status(outcome.status);
    res.setHeader('Cache-Control', 'no-store');
    if (outcome.replayed) res.setHeader('Idempotency-Replayed', 'true');
    return outcome.body;
  }
}
