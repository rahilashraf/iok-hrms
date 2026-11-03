import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../config/app-config.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { PrismaDatabaseProbe, ProbeTimeoutError, withTimeout } from './database-probe.js';

const config = { database: { url: 'postgresql://x@y/z', healthTimeoutMs: 50 } } as AppConfig;

function probeWith(queryRaw: () => Promise<unknown>): PrismaDatabaseProbe {
  const prisma = { $queryRaw: queryRaw } as unknown as PrismaService;
  return new PrismaDatabaseProbe(prisma, config);
}

describe('withTimeout', () => {
  it('resolves with the value when work finishes in time', async () => {
    await expect(withTimeout(Promise.resolve('done'), 50)).resolves.toBe('done');
  });

  it('rejects with ProbeTimeoutError when work is too slow', async () => {
    const slow = new Promise((resolve) => setTimeout(resolve, 500));
    await expect(withTimeout(slow, 10)).rejects.toBeInstanceOf(ProbeTimeoutError);
  });
});

describe('PrismaDatabaseProbe', () => {
  it('reports reachable when the query succeeds', async () => {
    await expect(probeWith(() => Promise.resolve([{ '?column?': 1 }])).isReachable()).resolves.toBe(
      true,
    );
  });

  it('reports unreachable, without throwing, when the query fails', async () => {
    const failing = () => Promise.reject(new Error('password authentication failed for "iok"'));
    await expect(probeWith(failing).isReachable()).resolves.toBe(false);
  });

  it('reports unreachable when the query hangs past the timeout', async () => {
    const hanging = () => new Promise(() => undefined);
    await expect(probeWith(hanging).isReachable()).resolves.toBe(false);
  });
});
