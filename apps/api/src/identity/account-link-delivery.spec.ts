import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { AppConfig } from '../config/app-config.js';
import {
  AccountLinkDeliveryFactory,
  type AccountLinkMessage,
  DevMailboxDelivery,
  ManualDelivery,
} from './account-link-delivery.js';

const message: AccountLinkMessage = {
  kind: 'invitation',
  to: 'synthetic@example.test',
  displayName: 'Synthetic Person',
  url: `http://localhost:3000/activate#token=${'S'.repeat(43)}`,
  expiresAt: new Date('2026-11-06T12:00:00Z'),
};

describe('account link delivery', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  });

  it('manual delivery sends nothing and says so', async () => {
    expect(await new ManualDelivery().deliver()).toEqual({ channel: 'MANUAL', delivered: false });
  });

  it('dev mailbox writes an owner-only file and never logs the link', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'iok-mailbox-unit-'));
    dirs.push(dir);
    const logged: string[] = [];
    vi.spyOn(Logger.prototype, 'log').mockImplementation((m: unknown) => {
      logged.push(String(m));
    });
    const result = await new DevMailboxDelivery(join(dir, 'box')).deliver(message);
    expect(result).toEqual({ channel: 'DEV_MAILBOX', delivered: true });
    const files = await readdir(join(dir, 'box'));
    expect(files).toHaveLength(1);
    const file = join(dir, 'box', files[0] ?? '');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'box'))).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      to: message.to,
      url: message.url,
      expiresAt: '2026-11-06T12:00:00.000Z',
    });
    expect(logged.join('\n')).not.toContain('S'.repeat(43));
  });

  it('dev mailbox reports not delivered when it cannot write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'iok-mailbox-unit-'));
    dirs.push(dir);
    await writeFile(join(dir, 'file'), '');
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const result = await new DevMailboxDelivery(join(dir, 'file', 'box')).deliver(message);
    expect(result).toEqual({ channel: 'DEV_MAILBOX', delivered: false });
  });

  it('the factory follows configuration', () => {
    const factory = (delivery: 'manual' | 'dev-mailbox') =>
      new AccountLinkDeliveryFactory({
        accounts: { delivery, devMailboxDir: '.dev-mailbox' },
      } as AppConfig).create();
    expect(factory('manual')).toBeInstanceOf(ManualDelivery);
    expect(factory('dev-mailbox')).toBeInstanceOf(DevMailboxDelivery);
  });
});
