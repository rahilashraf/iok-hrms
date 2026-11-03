import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { AccountControl } from './account-control.js';
import { AccountLinkDeliveryFactory } from './account-link-delivery.js';
import { BootstrapService } from './bootstrap.service.js';
import { IdentityController } from './identity.controller.js';
import { InvitationService } from './invitation.service.js';
import { PasswordResetService } from './password-reset.service.js';
import { TokenEndpointRateLimit } from './token-rate-limit.js';

/**
 * Account lifecycle before and around sign-in: invitations and activation, administrator
 * password resets, and the first-Owner bootstrap used by the operator CLI.
 */
@Module({
  imports: [AccessModule, AuthModule],
  controllers: [IdentityController],
  providers: [
    InvitationService,
    PasswordResetService,
    BootstrapService,
    AccountLinkDeliveryFactory,
    TokenEndpointRateLimit,
    AccountControl,
  ],
  exports: [BootstrapService, AccountControl, PasswordResetService],
})
export class IdentityModule {}
