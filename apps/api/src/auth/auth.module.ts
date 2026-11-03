import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { LoginProtection } from './login-protection.js';
import { PasswordHasher } from './password/password-hasher.js';
import { PasswordPolicy } from './password/password-policy.js';
import { SessionService } from './session/session.service.js';

/**
 * Authentication and sessions. Registers the global AuthGuard, so every route in every
 * module requires a session unless marked `@Public()`.
 */
@Module({
  imports: [AccessModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    SessionService,
    LoginProtection,
    PasswordHasher,
    PasswordPolicy,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
  exports: [SessionService, PasswordHasher, PasswordPolicy],
})
export class AuthModule {}
