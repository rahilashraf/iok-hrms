import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { DeliveryResult } from '@iok/contracts';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';

export interface AccountLinkMessage {
  readonly kind: 'invitation' | 'password_reset';
  readonly to: string;
  readonly displayName: string;
  /** Contains the one-time token: never log it, audit it or store it. */
  readonly url: string;
  readonly expiresAt: Date;
}

/**
 * Delivers one-time links. Creating an invitation and delivering it are separate facts: the
 * result says honestly what happened, and nothing claims delivery that did not occur.
 *
 * Implementations:
 * - `manual` (default): sends nothing ({ channel: MANUAL, delivered: false }); the API returns
 *   the link once to the authorised administrator, who hands it over (decision Q1).
 * - `dev-mailbox`: writes the message to a local file (owner-only permissions) for local
 *   testing; refused in production by configuration validation.
 * - Email (Google Workspace for iokfoundation.org) is a future implementation of this
 *   interface; it is not part of this batch.
 */
export abstract class AccountLinkDelivery {
  abstract readonly channel: DeliveryResult['channel'];
  abstract deliver(message: AccountLinkMessage): Promise<DeliveryResult>;
}

export class ManualDelivery extends AccountLinkDelivery {
  readonly channel = 'MANUAL' as const;

  deliver(): Promise<DeliveryResult> {
    return Promise.resolve({ channel: 'MANUAL', delivered: false });
  }
}

export class DevMailboxDelivery extends AccountLinkDelivery {
  readonly channel = 'DEV_MAILBOX' as const;
  private readonly logger = new Logger(DevMailboxDelivery.name);

  constructor(private readonly directory: string) {
    super();
  }

  async deliver(message: AccountLinkMessage): Promise<DeliveryResult> {
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const file = join(
        this.directory,
        `${new Date().toISOString().replaceAll(':', '-')}-${message.kind}-${randomUUID()}.json`,
      );
      await writeFile(
        file,
        JSON.stringify({ ...message, expiresAt: message.expiresAt.toISOString() }, null, 2),
        { mode: 0o600, flag: 'wx' },
      );
      // The file name only: the link itself never reaches the log.
      this.logger.log(`Development mailbox: ${message.kind} written for local testing`);
      return { channel: 'DEV_MAILBOX', delivered: true };
    } catch {
      this.logger.warn(`Development mailbox: could not write ${message.kind}`);
      return { channel: 'DEV_MAILBOX', delivered: false };
    }
  }
}

@Injectable()
export class AccountLinkDeliveryFactory {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  create(): AccountLinkDelivery {
    return this.config.accounts.delivery === 'dev-mailbox'
      ? new DevMailboxDelivery(this.config.accounts.devMailboxDir)
      : new ManualDelivery();
  }
}
