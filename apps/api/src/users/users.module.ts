import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { UsersController } from './users.controller.js';
import { UsersService } from './users.service.js';

/** User directory, account administration, lifecycle and administrative sessions. */
@Module({
  imports: [AccessModule, AuthModule, IdentityModule],
  controllers: [UsersController],
  providers: [UsersService],
})
export class UsersModule {}
