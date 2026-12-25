import { Controller, Get, HttpCode, Patch, Post, Put, Res } from '@nestjs/common';
import {
  type AgeReclassificationRequest,
  ageReclassificationRequestSchema,
  type ArchiveContactRequest,
  archiveContactRequestSchema,
  type ContactPoint,
  type CreateContactRequest,
  createContactRequestSchema,
  type CreateEmergencyContactRequest,
  createEmergencyContactRequestSchema,
  type CreatePersonRequest,
  createPersonRequestSchema,
  type EmergencyContactRecord,
  idParamsSchema,
  type PersonCreatedResponse,
  personContactParamsSchema,
  type PersonDetail,
  type PersonHistoryQuery,
  personHistoryQuerySchema,
  type PersonHistoryResponse,
  type PersonLifecycleRequest,
  personLifecycleRequestSchema,
  type SetEmployeeIdRequest,
  setEmployeeIdRequestSchema,
  type PersonLifecycleResponse,
  type PersonListQuery,
  personListQuerySchema,
  type PersonListResponse,
  type ProtectedDetails,
  type UpdateContactRequest,
  updateContactRequestSchema,
  type UpdateEmergencyContactRequest,
  updateEmergencyContactRequestSchema,
  type UpdatePersonRequest,
  updatePersonRequestSchema,
  type UpdateProtectedDetailsRequest,
  updateProtectedDetailsRequestSchema,
} from '@iok/contracts';
import type { Response } from 'express';
import { RequirePermissions, RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import {
  IDEMPOTENCY_REPLAYED_HEADER,
  IdempotencyKeyHeader,
} from '../common/idempotency/idempotency.js';
import {
  ValidatedBody,
  ValidatedParams,
  ValidatedQuery,
} from '../common/validation/zod-validation.pipe.js';
import { PeopleService } from './people.service.js';

type Id = { id: string };
type ContactIds = { id: string; contactId: string };

/**
 * People (Phase 2, Batch 2.3; API-CONTRACTS.md §3).
 *
 * - Reads declare `workforce.read` / `workforce.read_protected` for a resource: the service
 *   decides coverage in SQL (organization-wide in this batch, with the shared age-protection
 *   predicate) and answers `404` for hidden or missing Persons.
 * - Every change needs organization-wide `workforce.manage` (decision P32), re-checked inside
 *   its transaction; protected data and age-protected Persons need the additional permissions
 *   named on each route.
 *
 * Deferred by design: `GET /me/person` and `GET /me/person/protected-details` need the
 * account link of Batch 2.5 and are not registered (no identity lookup by email or name).
 */
@Controller('people')
export class PeopleController {
  constructor(private readonly people: PeopleService) {}

  @Get()
  @RequirePermissionsForResource('workforce.read')
  list(
    @CurrentAuth() auth: AuthContext,
    @ValidatedQuery(personListQuerySchema) q: PersonListQuery,
  ): Promise<PersonListResponse> {
    return this.people.list(auth, q);
  }

  @Post()
  @RequirePermissions('workforce.manage')
  async create(
    @CurrentAuth() auth: AuthContext,
    @ValidatedBody(createPersonRequestSchema) body: CreatePersonRequest,
    @IdempotencyKeyHeader() key: string | null,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PersonCreatedResponse> {
    const result = await this.people.create(auth, body, key);
    res.status(result.status);
    if (result.replayed) res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    return result.body;
  }

  @Get(':id')
  @RequirePermissionsForResource('workforce.read')
  detail(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<PersonDetail> {
    return this.people.detail(auth, p.id);
  }

  @Patch(':id')
  @RequirePermissions('workforce.manage')
  update(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updatePersonRequestSchema) body: UpdatePersonRequest,
  ): Promise<PersonDetail> {
    return this.people.update(auth, p.id, body);
  }

  @Post(':id/age-classification')
  @HttpCode(200)
  @RequirePermissions('workforce.manage', 'workforce.read_minors')
  reclassify(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(ageReclassificationRequestSchema) body: AgeReclassificationRequest,
  ): Promise<PersonDetail> {
    return this.people.reclassify(auth, p.id, body);
  }

  /** Owner decisions ID-2, ID-3: assign a missing employee ID; an Owner corrects one. */
  @Post(':id/employee-id')
  @HttpCode(200)
  @RequirePermissions('workforce.manage')
  setEmployeeId(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(setEmployeeIdRequestSchema) body: SetEmployeeIdRequest,
  ): Promise<PersonDetail> {
    return this.people.setEmployeeId(auth, p.id, body);
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  @RequirePermissions('workforce.manage')
  deactivate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(personLifecycleRequestSchema) body: PersonLifecycleRequest,
  ): Promise<PersonLifecycleResponse> {
    return this.people.setStatus(auth, p.id, 'INACTIVE', body);
  }

  @Post(':id/reactivate')
  @HttpCode(200)
  @RequirePermissions('workforce.manage')
  reactivate(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(personLifecycleRequestSchema) body: PersonLifecycleRequest,
  ): Promise<PersonLifecycleResponse> {
    return this.people.setStatus(auth, p.id, 'ACTIVE', body);
  }

  @Get(':id/protected-details')
  @RequirePermissionsForResource('workforce.read_protected')
  protectedDetails(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<ProtectedDetails> {
    return this.people.protectedDetails(auth, p.id);
  }

  @Put(':id/protected-details')
  @RequirePermissions('workforce.manage', 'workforce.read_protected')
  updateProtectedDetails(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(updateProtectedDetailsRequestSchema) body: UpdateProtectedDetailsRequest,
  ): Promise<ProtectedDetails> {
    return this.people.updateProtectedDetails(auth, p.id, body);
  }

  @Post(':id/contacts')
  @RequirePermissions('workforce.manage')
  createContact(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createContactRequestSchema) body: CreateContactRequest,
  ): Promise<ContactPoint> {
    return this.people.createContact(auth, p.id, body);
  }

  @Patch(':id/contacts/:contactId')
  @RequirePermissions('workforce.manage')
  updateContact(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(personContactParamsSchema) p: ContactIds,
    @ValidatedBody(updateContactRequestSchema) body: UpdateContactRequest,
  ): Promise<ContactPoint> {
    return this.people.updateContact(auth, p.id, p.contactId, body);
  }

  @Post(':id/contacts/:contactId/archive')
  @HttpCode(200)
  @RequirePermissions('workforce.manage')
  archiveContact(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(personContactParamsSchema) p: ContactIds,
    @ValidatedBody(archiveContactRequestSchema) body: ArchiveContactRequest,
  ): Promise<ContactPoint> {
    return this.people.archiveContact(auth, p.id, p.contactId, body);
  }

  @Post(':id/emergency-contacts')
  @RequirePermissions('workforce.manage', 'workforce.read_protected')
  createEmergencyContact(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(createEmergencyContactRequestSchema) body: CreateEmergencyContactRequest,
  ): Promise<EmergencyContactRecord> {
    return this.people.createEmergencyContact(auth, p.id, body);
  }

  @Patch(':id/emergency-contacts/:contactId')
  @RequirePermissions('workforce.manage', 'workforce.read_protected')
  updateEmergencyContact(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(personContactParamsSchema) p: ContactIds,
    @ValidatedBody(updateEmergencyContactRequestSchema) body: UpdateEmergencyContactRequest,
  ): Promise<EmergencyContactRecord> {
    return this.people.updateEmergencyContact(auth, p.id, p.contactId, body);
  }

  @Post(':id/emergency-contacts/:contactId/archive')
  @HttpCode(200)
  @RequirePermissions('workforce.manage', 'workforce.read_protected')
  archiveEmergencyContact(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(personContactParamsSchema) p: ContactIds,
    @ValidatedBody(archiveContactRequestSchema) body: ArchiveContactRequest,
  ): Promise<EmergencyContactRecord> {
    return this.people.archiveEmergencyContact(auth, p.id, p.contactId, body);
  }

  @Get(':id/history')
  @RequirePermissionsForResource('workforce.read')
  history(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedQuery(personHistoryQuerySchema) q: PersonHistoryQuery,
  ): Promise<PersonHistoryResponse> {
    return this.people.history(auth, p.id, q);
  }
}
