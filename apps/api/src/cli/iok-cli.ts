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
import { BootstrapRefusal, BootstrapService } from '../identity/bootstrap.service.js';

/**
 * Operator commands. Run inside the deployed service (e.g. `railway ssh`) or locally:
 *
 *   pnpm --filter @iok/api cli bootstrap-owner --email <email> --name <name> --operator <who>
 *       [--reissue] [--output <new-file>]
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
