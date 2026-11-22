import { Body, Controller, Get, HttpCode, Patch, Post, Put, Req, Res } from '@nestjs/common';
import {
  type AssignAttendanceNumberRequest,
  assignAttendanceNumberRequestSchema,
  type AttendanceIdentity,
  type AttendanceIdentityActionRequest,
  attendanceIdentityActionRequestSchema,
  type AttendanceIdentityQuery,
  attendanceIdentityQuerySchema,
  type CreateKioskDeviceRequest,
  createKioskDeviceRequestSchema,
  type CreateKioskDeviceResponse,
  idParamsSchema,
  KIOSK_ROUTES,
  type KioskDevice,
  type KioskDeviceListQuery,
  kioskDeviceListQuerySchema,
  type KioskDeviceListResponse,
  kioskEnrollRequestSchema,
  type KioskEnrollResponse,
  kioskHeartbeatRequestSchema,
  type KioskHeartbeatResponse,
  kioskIdentifyRequestSchema,
  type KioskIdentifyResponse,
  type KioskLifecycleRequest,
  kioskLifecycleRequestSchema,
  type KioskNetworksRequest,
  kioskNetworksRequestSchema,
  type KioskNetworksResponse,
  type KioskNonceResponse,
  kioskRotateRequestSchema,
  type IssuePinResponse,
  type ReEnrollKioskResponse,
  type SetOwnPinRequest,
  setOwnPinRequestSchema,
  type SetOwnPinResponse,
  type UpdateKioskDeviceRequest,
  updateKioskDeviceRequestSchema,
} from '@iok/contracts';
import type { Response } from 'express';
import { z } from 'zod';
import {
  RequirePermissions,
  RequirePermissionsForResource,
  SelfService,
} from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth, Public } from '../auth/auth-context.js';
import { AppException } from '../common/errors/app-exception.js';
import { IdempotencyKeyHeader } from '../common/idempotency/idempotency.js';
import {
  toFieldErrors,
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { AttendanceIdentitiesService } from './attendance-identities.service.js';
import { KioskDeviceAuth, type RawBodyRequest, sourceIpOf } from './kiosk-device-auth.js';
import { KioskDeviceFlowService } from './kiosk-device-flow.service.js';
import { KioskDevicesService } from './kiosk-devices.service.js';
import { KioskIdentifyService } from './kiosk-identify.service.js';

type Id = { id: string };
const personParamsSchema = z.strictObject({ personId: z.uuid() });
const locationParamsSchema = z.strictObject({ workLocationId: z.uuid() });

/** Responses carrying a one-time secret are never cached (the global no-store also applies). */
function secret(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

/**
 * Kiosk device administration (API-CONTRACTS §2): `kiosks.manage`, organization-wide, MFA (checked
 * again by the service in its transaction).
 */
@Controller('attendance')
export class KioskAdminController {
  constructor(
    private readonly devices: KioskDevicesService,
    private readonly identities: AttendanceIdentitiesService,
  ) {}

  @Post('kiosks')
  @RequirePermissions('kiosks.manage')
  async create(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createKioskDeviceRequestSchema) body: CreateKioskDeviceRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CreateKioskDeviceResponse> {
    secret(res);
    const result = await this.devices.create(auth, body, key);
    res.status(result.status);
    return result.body;
  }

  @Get('kiosks')
  @RequirePermissions('kiosks.manage')
  list(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(kioskDeviceListQuerySchema) q: KioskDeviceListQuery,
  ): Promise<KioskDeviceListResponse> {
    return this.devices.list(auth, q);
  }

  @Get('kiosks/:id')
  @RequirePermissions('kiosks.manage')
  get(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<KioskDevice> {
    return this.devices.get(auth, p.id);
  }

  @Patch('kiosks/:id')
  @RequirePermissions('kiosks.manage')
  update(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateKioskDeviceRequestSchema) body: UpdateKioskDeviceRequest,
  ): Promise<KioskDevice> {
    return this.devices.update(auth, p.id, body);
  }

  @Post('kiosks/:id/suspend')
  @HttpCode(200)
  @RequirePermissions('kiosks.manage')
  suspend(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(kioskLifecycleRequestSchema) body: KioskLifecycleRequest,
  ): Promise<KioskDevice> {
    return this.devices.suspend(auth, p.id, body);
  }

  @Post('kiosks/:id/resume')
  @HttpCode(200)
  @RequirePermissions('kiosks.manage')
  resume(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(kioskLifecycleRequestSchema) body: KioskLifecycleRequest,
  ): Promise<KioskDevice> {
    return this.devices.resume(auth, p.id, body);
  }

  @Post('kiosks/:id/revoke')
  @HttpCode(200)
  @RequirePermissions('kiosks.manage')
  revoke(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(kioskLifecycleRequestSchema) body: KioskLifecycleRequest,
  ): Promise<KioskDevice> {
    return this.devices.revoke(auth, p.id, body);
  }

  @Post('kiosks/:id/re-enroll')
  @HttpCode(200)
  @RequirePermissions('kiosks.manage')
  async reEnroll(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(kioskLifecycleRequestSchema) body: KioskLifecycleRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReEnrollKioskResponse> {
    secret(res);
    const result = await this.devices.reEnroll(auth, p.id, body, key);
    res.status(result.status);
    return result.body;
  }

  @Get('kiosk-networks/:workLocationId')
  @RequirePermissions('kiosks.manage')
  getNetworks(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(locationParamsSchema) p: { workLocationId: string },
  ): Promise<KioskNetworksResponse> {
    return this.devices.getNetworks(auth, p.workLocationId);
  }

  @Put('kiosk-networks/:workLocationId')
  @RequirePermissions('kiosks.manage')
  putNetworks(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(locationParamsSchema) p: { workLocationId: string },
    @ValidatedBody(kioskNetworksRequestSchema) body: KioskNetworksRequest,
  ): Promise<KioskNetworksResponse> {
    return this.devices.putNetworks(auth, p.workLocationId, body);
  }

  // ---------------------------------------------------------------------------------------------
  // Identities and PINs (API-CONTRACTS §4; 4.2-Q3, 4.2-Q4). The service enforces the boundary.
  // ---------------------------------------------------------------------------------------------

  @Get('identities')
  @RequirePermissionsForResource('attendance.manage_pins')
  identity(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(attendanceIdentityQuerySchema) q: AttendanceIdentityQuery,
  ): Promise<AttendanceIdentity> {
    return this.identities.get(auth, q.personId);
  }

  @Post('identities/:personId/number')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.manage_pins')
  assignNumber(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(personParamsSchema) p: { personId: string },
    @ValidatedBody(assignAttendanceNumberRequestSchema) body: AssignAttendanceNumberRequest,
  ): Promise<AttendanceIdentity> {
    return this.identities.assignNumber(auth, p.personId, body);
  }

  @Post('identities/:personId/pin')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.manage_pins')
  async issuePin(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(personParamsSchema) p: { personId: string },
    @ValidatedBody(attendanceIdentityActionRequestSchema) body: AttendanceIdentityActionRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IssuePinResponse> {
    secret(res);
    const result = await this.identities.issuePin(auth, p.personId, body, key);
    res.status(result.status);
    return result.body;
  }

  @Post('identities/:personId/unlock')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.manage_pins')
  unlock(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(personParamsSchema) p: { personId: string },
    @ValidatedBody(attendanceIdentityActionRequestSchema) body: AttendanceIdentityActionRequest,
  ): Promise<AttendanceIdentity> {
    return this.identities.unlock(auth, p.personId, body);
  }

  @Post('identities/:personId/suspend')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.manage_pins')
  suspendPin(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(personParamsSchema) p: { personId: string },
    @ValidatedBody(attendanceIdentityActionRequestSchema) body: AttendanceIdentityActionRequest,
  ): Promise<AttendanceIdentity> {
    return this.identities.suspend(auth, p.personId, body);
  }

  @Post('identities/:personId/restore')
  @HttpCode(200)
  @RequirePermissionsForResource('attendance.manage_pins')
  restorePin(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(personParamsSchema) p: { personId: string },
    @ValidatedBody(attendanceIdentityActionRequestSchema) body: AttendanceIdentityActionRequest,
  ): Promise<AttendanceIdentity> {
    return this.identities.restore(auth, p.personId, body);
  }
}

/** `POST /me/attendance/pin` (P4-D4 self-service; password + TOTP step-up in the request). */
@Controller('me/attendance')
export class MyAttendancePinController {
  constructor(private readonly identities: AttendanceIdentitiesService) {}

  @Post('pin')
  @HttpCode(200)
  @SelfService()
  setOwnPin(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(setOwnPinRequestSchema) body: SetOwnPinRequest,
  ): Promise<SetOwnPinResponse> {
    return this.identities.setOwnPin(auth, body);
  }
}

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppException('VALIDATION_FAILED', { errors: toFieldErrors('body', result.error) });
  }
  return result.data;
}

/**
 * Device routes (API-CONTRACTS §3). No session cookie is read (public to the session guard); every
 * route except enrollment is authenticated by the device signature BEFORE its body is validated
 * or any hashing happens (KIOSK-SECURITY §6: denial of service).
 */
@Controller('kiosk')
@Public()
export class KioskDeviceController {
  constructor(
    private readonly auth: KioskDeviceAuth,
    private readonly flow: KioskDeviceFlowService,
    private readonly identify_: KioskIdentifyService,
  ) {}

  @Post('enroll')
  @HttpCode(200)
  enroll(@Req() req: RawBodyRequest, @Body() body: unknown): Promise<KioskEnrollResponse> {
    if (req.originalUrl.includes('?')) {
      throw new AppException('BAD_REQUEST', { detail: 'Kiosk routes take no query parameters.' });
    }
    return this.flow.enroll(parse(kioskEnrollRequestSchema, body), sourceIpOf(req));
  }

  @Post('rotate')
  @HttpCode(200)
  async rotate(@Req() req: RawBodyRequest, @Body() body: unknown): Promise<KioskEnrollResponse> {
    const ctx = await this.auth.authenticate(req, KIOSK_ROUTES.rotate, { nonce: true });
    return this.flow.rotate(ctx, parse(kioskRotateRequestSchema, body));
  }

  @Get('nonce')
  async nonce(@Req() req: RawBodyRequest): Promise<KioskNonceResponse> {
    const ctx = await this.auth.authenticate(req, KIOSK_ROUTES.nonce, { nonce: false });
    return this.flow.nonce(ctx);
  }

  @Post('heartbeat')
  @HttpCode(200)
  async heartbeat(
    @Req() req: RawBodyRequest,
    @Body() body: unknown,
  ): Promise<KioskHeartbeatResponse> {
    const ctx = await this.auth.authenticate(req, KIOSK_ROUTES.heartbeat, { nonce: true });
    return this.flow.heartbeat(ctx, parse(kioskHeartbeatRequestSchema, body));
  }

  @Post('identify')
  @HttpCode(200)
  async identify(
    @Req() req: RawBodyRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KioskIdentifyResponse> {
    const ctx = await this.auth.authenticate(req, KIOSK_ROUTES.identify, { nonce: true });
    secret(res);
    return this.identify_.identify(ctx, parse(kioskIdentifyRequestSchema, body));
  }

  @Post('end-interaction')
  @HttpCode(204)
  async endInteraction(@Req() req: RawBodyRequest): Promise<void> {
    // The token is taken only from the verified, signature-bound header (never re-read).
    const { ctx, interactionToken } = await this.auth.authenticateWithInteraction(
      req,
      KIOSK_ROUTES.endInteraction,
    );
    // No second representation: the request carries no body (a token there would contradict the
    // signed header).
    if ((req.rawBody?.length ?? 0) > 0 || Number(req.get('content-length') ?? '0') > 0) {
      throw new AppException('BAD_REQUEST', { detail: 'This request takes no body.' });
    }
    await this.identify_.endInteraction(ctx, interactionToken);
  }
}
