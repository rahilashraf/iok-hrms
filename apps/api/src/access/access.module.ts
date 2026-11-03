import { Module } from '@nestjs/common';
import { AccessController } from './access.controller.js';
import { AccessMutations } from './access-mutation.js';
import { AccessService } from './access.service.js';
import { AuthorizationService } from './authorization.service.js';
import { SCOPE_RESOLVERS } from './authorization.types.js';
import { PHASE_1_SCOPE_RESOLVERS } from './scope-resolvers.js';

/**
 * Roles, permissions and scoped authorization. Exports AuthorizationService for the global
 * AuthGuard and for future modules' resource-level checks.
 */
@Module({
  controllers: [AccessController],
  providers: [
    AccessService,
    AccessMutations,
    AuthorizationService,
    { provide: SCOPE_RESOLVERS, useValue: PHASE_1_SCOPE_RESOLVERS },
  ],
  exports: [AuthorizationService, AccessMutations, AccessService],
})
export class AccessModule {}
