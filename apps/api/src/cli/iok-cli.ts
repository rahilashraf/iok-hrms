import 'reflect-metadata';
import { open, unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { NestFactory } from '@nestjs/core';
import { z } from 'zod';
import { AppModule } from '../app.module.js';
import { SystemClock, type Clock } from '../common/clock.js';
import { createLogger, NestLoggerAdapter } from '../common/logging/logger.js';
import { ConfigValidationError, loadConfig } from '../config/app-config.js';
import { DocumentReconciliationService } from '../documents/document-reconciliation.service.js';
import { BootstrapRefusal, BootstrapService } from '../identity/bootstrap.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Operator commands. Run inside the deployed service (e.g. `railway ssh`) or locally:
 *
 *   pnpm --filter @iok/api cli bootstrap-owner --email <email> --name <name> --operator <who>
 *       [--reissue] [--output <new-file>]
 *   pnpm --filter @iok/api cli documents-reconcile [--verify] [--stale-minutes <n>]
 *   pnpm --filter @iok/api cli documents-resolve-orphan --object <id> --operator-user <user id>
 *       --reason <text>
 *   pnpm --filter @iok/api cli schedule-invariants-check
 *
 * The one-time activation link is a secret: it is written to the terminal only when stdout
 * is an interactive terminal, or to a new file created with owner-only permissions via
 * --output. It is never written to logs, which go to stderr.
 */

export const EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  alreadyInitialized: 3,
  invitationPending: 4,
  accountExists: 5,
  /** The check itself could not run (database, timeout): never confused with a violation. */
  checkNotRun: 6,
} as const;

export interface CliStream {
  write(chunk: string): unknown;
  readonly isTTY?: boolean;
}

export interface CliIo {
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: CliStream;
  readonly stderr: CliStream;
  readonly clock?: Clock;
}

const USAGE = `Usage:
  iok-cli bootstrap-owner --email <email> --name <display name> --operator <your name>
                          [--reissue] [--output <new file>]

Creates the first Owner's one-time activation link on a new installation. Refuses once an
active Owner exists. The Owner opens the link, chooses a password, then signs in normally.

  --reissue        replace a pending bootstrap invitation (the previous link stops working)
  --output <file>  write the link to a new file (mode 0600) instead of the terminal;
                   required when stdout is not an interactive terminal

  iok-cli documents-reconcile [--verify] [--stale-minutes <n>]

Reconciles the document store with the database (Batch 2.10): marks interrupted uploads as
orphaned, recovers object references, lists orphans awaiting a Shared Drive administrator and
store objects unknown to the database; --verify also checks every committed object. Prints a
JSON report of identifiers only. Never deletes or moves stored objects.

  iok-cli documents-resolve-orphan --object <storage object id> --operator-user <user id>
                                   --reason <text>

Records that a Shared Drive administrator has handled an orphaned object (audited).

  iok-cli schedule-invariants-check

Runs the scheduling invariant view (schedule_invariant_violations: I1–I9, publication and
coverage invariants) in a read-only transaction and prints a JSON report of invariant codes,
counts and entity ids only. Exit 0 when the view is empty, 1 when any violation exists (alert
and investigate; see docs/SECURITY-OPERATIONS.md), 6 when the check could not run. Writes nothing. Run it at least weekly
(ARCHITECTURE-CLARIFICATIONS R10.3; F8 item 3, Batch 3.8).
`;

const bootstrapArgs = z
  .object({
    email: z.string().trim().pipe(z.email('must be a valid email address')),
    name: z.string().trim().min(1, 'is required').max(200),
    operator: z.string().trim().min(1, 'is required').max(100),
    reissue: z.boolean().default(false),
    output: z.string().min(1).optional(),
  })
  .strict();

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === 'help') {
    io.stdout.write(USAGE);
    return command === undefined ? EXIT.usage : EXIT.ok;
  }
  if (command === 'documents-reconcile' || command === 'documents-resolve-orphan') {
    return runDocumentsCommand(command, rest, io);
  }
  if (command === 'schedule-invariants-check') {
    return runInvariantCheck(rest, io);
  }
  if (command !== 'bootstrap-owner') {
    io.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
    return EXIT.usage;
  }

  let parsed: z.infer<typeof bootstrapArgs>;
  try {
    const { values } = parseArgs({
      args: [...rest],
      options: {
        email: { type: 'string' },
        name: { type: 'string' },
        operator: { type: 'string' },
        reissue: { type: 'boolean' },
        output: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    });
    const result = bootstrapArgs.safeParse(values);
    if (!result.success) {
      const problems = result.error.issues.map((i) => `--${i.path.join('.')} ${i.message}`);
      io.stderr.write(`${problems.join('\n')}\n\n${USAGE}`);
      return EXIT.usage;
    }
    parsed = result.data;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : 'Invalid arguments'}\n\n${USAGE}`);
    return EXIT.usage;
  }

  if (!parsed.output && !io.stdout.isTTY) {
    io.stderr.write(
      'Refusing to write a one-time activation link to a non-interactive output (it could ' +
        'end up in a log). Run in an interactive terminal or pass --output <new file>.\n',
    );
    return EXIT.usage;
  }

  let config;
  try {
    config = loadConfig(io.env);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      io.stderr.write(`${error.message}\n`); // variable names only, never values
      return EXIT.usage;
    }
    throw error;
  }

  // Claim the output file first (exclusive create, owner-only) so nothing is issued that
  // cannot be handed over.
  const outputFile = parsed.output ? await openOutput(parsed.output, io) : undefined;
  if (outputFile === null) return EXIT.usage;

  const logger = createLogger(config, { write: (chunk: string) => io.stderr.write(chunk) });
  const app = await NestFactory.createApplicationContext(
    AppModule.forRoot(config, { logger, clock: io.clock ?? new SystemClock() }),
    { logger: new NestLoggerAdapter(logger), abortOnError: false },
  );
  let wrote = false;
  try {
    const result = await app.get(BootstrapService).inviteFirstOwner({
      email: parsed.email,
      displayName: parsed.name,
      operator: parsed.operator,
      reissue: parsed.reissue,
    });
    const message =
      `Owner activation link (single use, expires ${result.expiresAt.toISOString()}):\n` +
      `${result.activationUrl}\n` +
      'Give it only to the intended Owner. They choose a password, then sign in normally.\n';
    if (outputFile) {
      await outputFile.handle.writeFile(message, 'utf8');
      wrote = true;
      io.stderr.write(`Bootstrap invitation created. Link written to ${parsed.output ?? ''}.\n`);
    } else {
      io.stdout.write(message);
    }
    return EXIT.ok;
  } catch (error) {
    if (error instanceof BootstrapRefusal) {
      io.stderr.write(`${error.message}\n`);
      return {
        already_initialized: EXIT.alreadyInitialized,
        invitation_pending: EXIT.invitationPending,
        account_exists: EXIT.accountExists,
      }[error.reason];
    }
    io.stderr.write(
      `Bootstrap failed: ${error instanceof Error ? error.name : 'UnknownError'}. Nothing was created.\n`,
    );
    return EXIT.failure;
  } finally {
    await app.close();
    if (outputFile) {
      await outputFile.handle.close();
      if (!wrote) await unlink(outputFile.path).catch(() => undefined);
    }
  }
}

const reconcileArgs = z
  .object({
    verify: z.boolean().default(false),
    'stale-minutes': z.coerce.number().int().min(15).max(10_080).default(60),
  })
  .strict();
const resolveArgs = z
  .object({
    object: z.uuid('must be a storage object id'),
    'operator-user': z.uuid('must be a user id'),
    reason: z.string().trim().min(5).max(500),
  })
  .strict();

async function runDocumentsCommand(
  command: 'documents-reconcile' | 'documents-resolve-orphan',
  rest: readonly string[],
  io: CliIo,
): Promise<number> {
  let values: Record<string, unknown>;
  try {
    values = parseArgs({
      args: [...rest],
      options:
        command === 'documents-reconcile'
          ? { verify: { type: 'boolean' }, 'stale-minutes': { type: 'string' } }
          : {
              object: { type: 'string' },
              'operator-user': { type: 'string' },
              reason: { type: 'string' },
            },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : 'Invalid arguments'}\n\n${USAGE}`);
    return EXIT.usage;
  }
  const schema = command === 'documents-reconcile' ? reconcileArgs : resolveArgs;
  const parsed = schema.safeParse(values);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `--${i.path.join('.')} ${i.message}`);
    io.stderr.write(`${problems.join('\n')}\n\n${USAGE}`);
    return EXIT.usage;
  }
  let config;
  try {
    config = loadConfig(io.env);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      io.stderr.write(`${error.message}\n`);
      return EXIT.usage;
    }
    throw error;
  }
  const logger = createLogger(config, { write: (chunk: string) => io.stderr.write(chunk) });
  const app = await NestFactory.createApplicationContext(
    AppModule.forRoot(config, { logger, clock: io.clock ?? new SystemClock() }),
    { logger: new NestLoggerAdapter(logger), abortOnError: false },
  );
  try {
    const service = app.get(DocumentReconciliationService);
    if (command === 'documents-reconcile') {
      const args = parsed.data as z.infer<typeof reconcileArgs>;
      const report = await service.reconcile({
        verify: args.verify,
        staleMinutes: args['stale-minutes'],
      });
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return report.incomplete ? EXIT.failure : EXIT.ok;
    }
    const args = parsed.data as z.infer<typeof resolveArgs>;
    await service.resolveOrphan(args.object, args['operator-user'], args.reason);
    io.stderr.write('Orphaned storage object marked resolved.\n');
    return EXIT.ok;
  } catch (error) {
    io.stderr.write(
      `${command} failed: ${error instanceof Error ? error.message : 'UnknownError'}\n`,
    );
    return EXIT.failure;
  } finally {
    await app.close();
  }
}

/** The most entity ids listed per invariant (the counts are always complete). */
const INVARIANT_SAMPLE = 50;

/**
 * Batch 3.8 (F8 item 3; ARCHITECTURE-CLARIFICATIONS R10.3 "weekly"): the periodic check of the
 * scheduling invariant view. Read-only (`SET TRANSACTION READ ONLY`), so it can run with a
 * read-only database role; the report holds invariant codes, counts and ids, never names.
 */
async function runInvariantCheck(rest: readonly string[], io: CliIo): Promise<number> {
  if (rest.length > 0) {
    io.stderr.write(`schedule-invariants-check takes no arguments\n\n${USAGE}`);
    return EXIT.usage;
  }
  let config;
  try {
    config = loadConfig(io.env);
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      io.stderr.write(`${error.message}\n`);
      return EXIT.usage;
    }
    throw error;
  }
  const logger = createLogger(config, { write: (chunk: string) => io.stderr.write(chunk) });
  const clock = io.clock ?? new SystemClock();
  const app = await NestFactory.createApplicationContext(
    AppModule.forRoot(config, { logger, clock }),
    { logger: new NestLoggerAdapter(logger), abortOnError: false },
  );
  try {
    const prisma = app.get(PrismaService);
    // The full view scans every duty (≈ 7–8 s at S31 volumes, docs/perf/phase-3-3.8.md);
    // Prisma's default 5 s interactive-transaction limit would abort it (security review M1).
    const rows = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        return tx.$queryRaw<{ invariant: string; entity_id: string }[]>`
          SELECT invariant, entity_id::text AS entity_id FROM schedule_invariant_violations
          ORDER BY invariant, entity_id`;
      },
      { timeout: 600_000, maxWait: 30_000 },
    );
    const byInvariant: Record<string, { count: number; entityIds: string[] }> = {};
    for (const r of rows) {
      const entry = (byInvariant[r.invariant] ??= { count: 0, entityIds: [] });
      entry.count += 1;
      if (entry.entityIds.length < INVARIANT_SAMPLE) entry.entityIds.push(r.entity_id);
    }
    const report = {
      checkedAt: clock.now().toISOString(),
      violations: rows.length,
      byInvariant,
    };
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (rows.length > 0) {
      io.stderr.write(
        `schedule-invariants-check: ${rows.length} violation(s) found. Investigate before further publication.\n`,
      );
      return EXIT.failure;
    }
    return EXIT.ok;
  } catch (error) {
    // Exit 6, never 1: a check that did not run is not a violation (security review M1). Only
    // the error's class is printed (no connection details, review I1).
    io.stderr.write(
      `schedule-invariants-check could not run (${error instanceof Error ? error.name : 'UnknownError'}). Nothing was checked; investigate and run it again.\n`,
    );
    return EXIT.checkNotRun;
  } finally {
    await app.close();
  }
}

async function openOutput(path: string, io: CliIo) {
  try {
    return { path, handle: await open(path, 'wx', 0o600) };
  } catch {
    io.stderr.write(`Cannot create ${path}: it must be a new file in a writable directory.\n`);
    return null;
  }
}

/* c8 ignore start -- process entry point; runCli is tested directly and via a spawned process */
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runCli(process.argv.slice(2), {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(
        `iok-cli failed: ${error instanceof Error ? error.name : 'UnknownError'}\n`,
      );
      process.exitCode = EXIT.failure;
    },
  );
}
/* c8 ignore stop */
