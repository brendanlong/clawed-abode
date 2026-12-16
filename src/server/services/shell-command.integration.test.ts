import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { abortShellCommands, runShellCommand, type ShellContext } from './shell-command';

vi.mock('@/lib/logger', async () => (await import('@/test/mock-logger')).mockLoggerModule());

let dir: string;
let ctx: ShellContext;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'shell-command-test-'));
  ctx = { workingDir: dir, env: { PATH: process.env.PATH, GREETING: 'hello' }, scope: null };
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('runShellCommand', () => {
  it('runs bash in the workspace with the session env', async () => {
    const result = await runShellCommand('s1', ctx, 'pwd; echo "$GREETING" | tr a-z A-Z');
    expect(result).toEqual({
      command: 'pwd; echo "$GREETING" | tr a-z A-Z',
      stdout: `${dir}\nHELLO\n`,
      stderr: '',
      exitCode: 0,
    });
  });

  it('reports stderr and a non-zero exit code', async () => {
    const result = await runShellCommand('s1', ctx, 'echo oops >&2; exit 3');
    expect(result?.stderr).toBe('oops\n');
    expect(result?.exitCode).toBe(3);
  });

  it('does not leak the server environment', async () => {
    process.env.SHELL_COMMAND_TEST_SECRET = 'x';
    try {
      const result = await runShellCommand('s1', ctx, 'echo "[$SHELL_COMMAND_TEST_SECRET]"');
      expect(result?.stdout).toBe('[]\n');
    } finally {
      delete process.env.SHELL_COMMAND_TEST_SECRET;
    }
  });

  it('resolves to null and kills the whole command when aborted', async () => {
    const run = runShellCommand('s2', ctx, 'sleep 30 | cat');
    // Let it start.
    await new Promise((resolve) => setTimeout(resolve, 100));
    abortShellCommands('s2');
    expect(await run).toBeNull();
  });

  it('finishes when the command exits, killing what it left in the background', async () => {
    const started = Date.now();
    const result = await runShellCommand('s3', ctx, 'sleep 30 & echo started');
    expect(result?.stdout).toBe('started\n');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('keeps the command out of the process arguments', async () => {
    const result = await runShellCommand('s1', ctx, 'cat /proc/$$/cmdline | tr "\\0" " "');
    expect(result?.stdout).not.toContain('/proc/');
  });
});
