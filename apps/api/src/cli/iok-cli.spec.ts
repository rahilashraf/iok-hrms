import { describe, expect, it } from 'vitest';
import { EXIT, runCli } from './iok-cli.js';

/** Argument handling that never reaches the database (full workflow: integration tests). */
function streams(tty: boolean) {
  const out = { text: '', isTTY: tty, write: (c: string) => (out.text += c) };
  const err = { text: '', isTTY: false, write: (c: string) => (err.text += c) };
  return { out, err };
}

async function run(argv: string[], options: { tty?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const { tty = true, env = {} } = options;
  const { out, err } = streams(tty);
  const code = await runCli(argv, { env, stdout: out, stderr: err });
  return { code, stdout: out.text, stderr: err.text };
}

const valid = ['bootstrap-owner', '--email', 'a@example.test', '--name', 'A', '--operator', 'Op'];

describe('iok-cli argument handling', () => {
  it('prints usage', async () => {
    expect((await run([])).code).toBe(EXIT.usage);
    const help = await run(['--help']);
    expect(help.code).toBe(EXIT.ok);
    expect(help.stdout).toContain('bootstrap-owner');
  });

  it('schedule-invariants-check takes no arguments and is listed in the usage', async () => {
    expect((await run(['--help'])).stdout).toContain('schedule-invariants-check');
    const res = await run(['schedule-invariants-check', '--fix']);
    expect(res.code).toBe(EXIT.usage);
    expect(res.stderr).toContain('takes no arguments');
  });

  it('rejects unknown commands, unknown options, positionals and missing values', async () => {
    expect((await run(['seed-owner'])).code).toBe(EXIT.usage);
    expect((await run([...valid, '--password', 'x'])).code).toBe(EXIT.usage);
    expect((await run([...valid, 'extra'])).code).toBe(EXIT.usage);
    const missing = await run(['bootstrap-owner', '--email', 'a@example.test']);
    expect(missing.code).toBe(EXIT.usage);
    expect(missing.stderr).toContain('--name');
    expect(missing.stderr).toContain('--operator');
    expect(
      (await run(['bootstrap-owner', '--email', 'nope', '--name', 'A', '--operator', 'B'])).code,
    ).toBe(EXIT.usage);
  });

  it('refuses a non-terminal stdout without --output', async () => {
    const res = await run(valid, { tty: false });
    expect(res.code).toBe(EXIT.usage);
    expect(res.stderr).toMatch(/non-interactive output/);
  });

  it('reports invalid configuration by variable name, without values', async () => {
    const res = await run(valid, { env: { DATABASE_URL: 'mysql://user:hunter-two@db/x' } });
    expect(res.code).toBe(EXIT.usage);
    expect(res.stderr).toContain('DATABASE_URL');
    expect(res.stderr).not.toContain('hunter-two');
  });
});
