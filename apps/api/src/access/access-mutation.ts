import { Injectable } from '@nestjs/common';
import type { ErrorCode, PermissionKey } from '@iok/contracts';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AppException, type AppExceptionOptions } from '../common/errors/app-exception.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuthorizationService } from './authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from './authorization.types.js';
import { lockAccessControl } from './delegation.js';

/** A refusal decided inside a transaction; audited after the rollback, then thrown. */
export class AccessRefusal extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly detail: string,
    readonly audit?: {
      action: string;
      details: Record<string, unknown>;
      subject?: { type: string; id: string };
    },
    readonly options: AppExceptionOptions = {},
  ) {
    super(detail);
    this.name = 'AccessRefusal';
  }
}

/**
 * Runs an access-control mutation the same way everywhere (roles, grants, invitations,
 * password resets):
 * 1. take the access-control advisory lock;
 * 2. re-read the actor's authority inside the transaction (it may have been revoked since
 *    the request was authorised) and require every listed permission organisation-wide;
 * 3. run `work`.
 * An {@link AccessRefusal} rolls everything back; its audit record is written after the
 * rollback (so it survives) and it becomes the matching API error.
 */
@Injectable()
export class AccessMutations {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  async run<T>(
    auth: AuthContext,
    permissions: readonly PermissionKey[],
    work: (tx: Prisma.TransactionClient, actorGrants: EffectiveGrant[]) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockAccessControl(tx);
        const actorGrants = await this.authz.loadGrants(auth.user.id, tx);
        for (const permission of permissions) {
          if (!(await this.authz.grantsCover(actorGrants, auth, permission, ORGANIZATION_TARGET))) {
            throw new AccessRefusal(
              'FORBIDDEN',
              'You do not have permission to perform this action.',
              {
                action: 'access.denied',
                details: { required: [...permissions], where: 'transaction' },
              },
            );
          }
        }
        return work(tx, actorGrants);
      });
    } catch (error) {
      if (!(error instanceof AccessRefusal)) throw error;
      if (error.audit) {
        await this.audit.record({
          action: error.audit.action,
          outcome: 'DENIED',
          actor: { type: 'USER', userId: auth.user.id },
          ...(error.audit.subject ? { subject: error.audit.subject } : {}),
          details: error.audit.details,
        });
      }
      throw new AppException(error.code, { detail: error.detail, ...error.options });
    }
  }
}
