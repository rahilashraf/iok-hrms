import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXIT, runCli } from '../src/cli/iok-cli.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { startApp, testConfig } from './helpers.js';
import { type Actor, actorWith } from './support/access.js';
import { scheduleClient } from './support/schedules.js';
import { createScratchDatabase, type ScratchDatabase } from './support/scratch-database.js';
import { addDays, torontoToday } from './support/work.js';

class Capture {
  text = '';
  constructor(readonly isTTY: boolean) {}
  write(chunk: string) {
    this.text += chunk;
    return true;
  }
}

/**
 * Phase 3, Batch 3.8 (F8 item 3; ARCHITECTURE-CLARIFICATIONS R10.3): the periodic, read-only
 * scheduling invariant check. On its own scratch database: an empty view exits 0; a violation
 * forced by direct SQL (triggers disabled, as only a privileged role could) exits 1 and is
 * reported by invariant code and id only; the check itself writes nothing. Synthetic data only.
 */
describe('iok-cli schedule-invariants-check (PostgreSQL, scratch database)', () => {
  let db: ScratchDatabase;
  let app: INestApplication;
  let prisma: PrismaService;
  let s: ReturnType<typeof scheduleClient>;
  let owner: Actor;
  const today = torontoToday();

  const check = async () => {
    const stdout = new Capture(false);
    const stderr = new Capture(false);
    const code = await runCli(['schedule-invariants-check'], {
      env: { ...db.env, NODE_ENV: 'test', LOG_LEVEL: 'error' },
      stdout,
      stderr,
    });
    return {
      code,
      report: JSON.parse(stdout.text) as {
        violations: number;
        byInvariant: Record<string, { count: number; entityIds: string[] }>;
      },
      stderr: stderr.text,
      stdout: stdout.text,
    };
  };

  beforeAll(async () => {
    db = await createScratchDatabase('invcheck');
    app = await startApp(testConfig({ DATABASE_URL: db.url, RATE_LIMIT_MAX: '100000' }));
    prisma = app.get(PrismaService);
    s = scheduleClient(app);
    owner = await actorWith(app, ['OWNER']);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  it('exits 0 with an empty report when every invariant holds', async () => {
    const program = await s.program(owner);
    const position = await s.position(owner);
    const person = await s.person(owner);
    const e = await s.engagement(owner, person, {
      kind: 'EMPLOYMENT',
      startDate: addDays(today, -10),
    });
    const a = await s.assignment(owner, e.id, {
      positionId: position,
      programId: program,
      startDate: addDays(today, -10),
    });
    await s.duty(owner, {
      assignmentId: a.id,
      localDate: addDays(today, 5),
      localStartTime: '09:00',
      localEndTime: '10:00',
    });
    const res = await check();
    expect(res.code).toBe(EXIT.ok);
    expect(res.report).toMatchObject({ violations: 0, byInvariant: {} });
  });

  it('exits 1 and reports the invariant code and id of a violation forced by direct SQL', async () => {
    const duty = await prisma.shiftOccurrence.findFirstOrThrow({
      select: { id: true, assignmentId: true },
    });
    // Only a privileged role can bypass the containment trigger; do so to simulate drift.
    await prisma.$executeRawUnsafe('ALTER TABLE assignments DISABLE TRIGGER USER');
    try {
      await prisma.$executeRaw`UPDATE assignments SET end_date = ${today}::date WHERE id = ${duty.assignmentId}::uuid`;
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE assignments ENABLE TRIGGER USER');
    }
    const counts = async () =>
      prisma.$queryRaw<{ n: bigint }[]>`
        SELECT (SELECT count(*) FROM audit_events) + (SELECT count(*) FROM shift_occurrences)
             + (SELECT sum(version) FROM shift_occurrences) AS n`;
    const before = await counts();
    const res = await check();
    expect(res.code).toBe(EXIT.failure);
    expect(res.report.violations).toBeGreaterThanOrEqual(1);
    expect(res.report.byInvariant.I6).toEqual({ count: 1, entityIds: [duty.id] });
    expect(res.stderr).toMatch(/violation\(s\) found/);
    // Identifiers and codes only: no names or labels in the report.
    expect(res.stdout).not.toMatch(/Synthetic|Given|Family/);
    // Read-only: nothing was written.
    expect(await counts()).toEqual(before);
    // Restore the scratch database's invariants for its drop.
    await prisma.$executeRawUnsafe('ALTER TABLE assignments DISABLE TRIGGER USER');
    try {
      await prisma.$executeRaw`UPDATE assignments SET end_date = NULL WHERE id = ${duty.assignmentId}::uuid`;
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE assignments ENABLE TRIGGER USER');
    }
    expect((await check()).code).toBe(EXIT.ok);
  });

  it('exits 6 (not 1) when the check cannot run, and prints no connection details', async () => {
    const url = new URL(db.url);
    url.pathname = '/iok_missing_invariant_check_test';
    const stdout = new Capture(false);
    const stderr = new Capture(false);
    const code = await runCli(['schedule-invariants-check'], {
      env: { ...db.env, DATABASE_URL: url.toString(), NODE_ENV: 'test', LOG_LEVEL: 'error' },
      stdout,
      stderr,
    });
    expect(code).toBe(EXIT.checkNotRun);
    expect(stdout.text).toBe('');
    expect(stderr.text).toMatch(/could not run/);
    expect(stderr.text).not.toMatch(/postgres(ql)?:\/\/|iok_missing_invariant_check_test/);
  });
});
