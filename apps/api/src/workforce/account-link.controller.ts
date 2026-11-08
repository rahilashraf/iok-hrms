import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import {
  type AccountLinkSuggestionsResponse,
  idParamsSchema,
  type LinkAccountRequest,
  linkAccountRequestSchema,
  type LinkAccountResponse,
  type MyAssignmentsResponse,
  type PersonDetail,
  type ProtectedDetails,
  type UnlinkAccountRequest,
  unlinkAccountRequestSchema,
  type UnlinkAccountResponse,
} from '@iok/contracts';
import { RequirePermissions, RequirePermissionsForResource } from '../access/access-decorators.js';
import { type AuthContext, CurrentAuth } from '../auth/auth-context.js';
import { ValidatedBody, ValidatedParams } from '../common/validation/zod-validation.pipe.js';
import { AccountLinkService } from './account-link.service.js';
import { SelfService } from './self.service.js';

type Id = { id: string };

/**
 * Account linking (Phase 2, Batch 2.5; API-CONTRACTS §4). Every route needs organization-wide
 * `workforce.manage` plus `users.read` (suggestions) or `users.manage` (link, unlink); the
 * service adds account control, the self-link ban and Person visibility under the EXCLUSIVE
 * access-control lock. No route links anything automatically.
 */
@Controller('people/:id/account-link')
export class AccountLinkController {
  constructor(private readonly links: AccountLinkService) {}

  @Get('suggestions')
  @RequirePermissions('workforce.manage', 'users.read')
  suggestions(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
  ): Promise<AccountLinkSuggestionsResponse> {
    return this.links.suggestions(auth, p.id);
  }

  @Post()
  @HttpCode(200)
  // B13-1 (approved 2026-11-08): linking defines SELF, so it also needs organization-wide
  // `workforce.read_protected` (closes security finding H1).
  @RequirePermissions('workforce.manage', 'users.manage', 'workforce.read_protected')
  link(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(linkAccountRequestSchema) body: LinkAccountRequest,
  ): Promise<LinkAccountResponse> {
    return this.links.link(auth, p.id, body);
  }

  @Post('remove')
  @HttpCode(200)
  // B13-1 (approved 2026-11-08): linking defines SELF, so it also needs organization-wide
  // `workforce.read_protected` (closes security finding H1).
  @RequirePermissions('workforce.manage', 'users.manage', 'workforce.read_protected')
  unlink(
    @CurrentAuth() auth: AuthContext,
    @ValidatedParams(idParamsSchema) p: Id,
    @ValidatedBody(unlinkAccountRequestSchema) body: UnlinkAccountRequest,
  ): Promise<UnlinkAccountResponse> {
    return this.links.unlink(auth, p.id, body);
  }
}

/**
 * The caller's own Person (Phase 2, Batch 2.5). No parameter names a Person: the account's
 * link decides it. The guard checks that the permission is held at some evaluable scope; the
 * service requires it to cover the linked Person (SELF or wider) and answers `404` when no
 * Person is linked.
 */
@Controller('me')
export class SelfController {
  constructor(private readonly self: SelfService) {}

  @Get('person')
  @RequirePermissionsForResource('workforce.read')
  person(@CurrentAuth() auth: AuthContext): Promise<PersonDetail> {
    return this.self.person(auth);
  }

  @Get('person/protected-details')
  @RequirePermissionsForResource('workforce.read_protected')
  protectedDetails(@CurrentAuth() auth: AuthContext): Promise<ProtectedDetails> {
    return this.self.protectedDetails(auth);
  }

  @Get('assignments')
  @RequirePermissionsForResource('workforce.read')
  assignments(@CurrentAuth() auth: AuthContext): Promise<MyAssignmentsResponse> {
    return this.self.assignments(auth);
  }
}
