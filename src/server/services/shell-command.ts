import { spawn } from 'child_process';
import { abortRegistry } from '@/lib/abort-registry';
import { createLogger, toError } from '@/lib/logger';
import { childScopeEnv, childScopeUnitName, type SessionScopeContext } from '@/lib/session-scope';
import { OutputTail, type ShellCommandResult } from '@/lib/shell-command';
import { sessionScopeNonce, stopScope } from './session-cgroup';

const log = createLogger('shell-command');

/** Matches the CLI's default for how much Bash output the model sees inline. */
const OUTPUT_LIMIT = 30_000;

/**
 * The command travels in the env rather than argv: under a scope, `systemd-run`
 * logs its command line to the journal, and a typed command may hold a secret.
 */
const COMMAND_ENV = 'CLAWED_SHELL_COMMAND';
const RUN_COMMAND_SCRIPT = `__clawed_command=$${COMMAND_ENV}; unset ${COMMAND_ENV}; eval "$__clawed_command"`;

/** Where and how a session's `!` commands run: like the agent's own Bash tool. */
export interface ShellContext {
  workingDir: string;
  /** The session CLI's env before scope wiring. */
  env: Record<string, string | undefined>;
  /** How the session's CLI is scoped, so a command gets a child scope; null when unscoped. */
  scope: SessionScopeContext | null;
}

/** Commands in flight per session, so Stop and teardown can kill them. */
const activeCommands = abortRegistry('shell-command.activeCommands');

export function abortShellCommands(sessionId: string): void {
  activeCommands.abortAll(sessionId);
}

/**
 * Run a user's `!` command with bash in the session's workspace, resolving to its
 * output, or null if it was aborted. It gets a child of the session's scope
 * through the same launcher as the CLI (with bash as the binary), so stopping the
 * session kills it. Anything it leaves running in the background is killed when
 * it exits, as otherwise it would hold the output pipes open.
 */
export async function runShellCommand(
  sessionId: string,
  ctx: ShellContext,
  command: string
): Promise<ShellCommandResult | null> {
  const run = activeCommands.start(sessionId);
  const { signal } = run.controller;
  const unit = ctx.scope && childScopeUnitName(ctx.scope.sessionScope, sessionScopeNonce());
  const runEnv: Record<string, string | undefined> = {
    ...ctx.env,
    ...(unit ? childScopeEnv(unit, 'bash') : {}),
    [COMMAND_ENV]: command,
  };

  log.info('Running shell command', { sessionId });
  try {
    return await new Promise<ShellCommandResult | null>((resolve) => {
      const stdout = new OutputTail(OUTPUT_LIMIT);
      const stderr = new OutputTail(OUTPUT_LIMIT);
      const child = spawn(ctx.scope?.launcherPath ?? 'bash', ['-c', RUN_COMMAND_SCRIPT], {
        cwd: ctx.workingDir,
        // Next's typing requires NODE_ENV; the agent env deliberately lacks the server's.
        env: runEnv as NodeJS.ProcessEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so a kill reaches everything it started.
        detached: true,
      });
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => stdout.append(chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => stderr.append(chunk));
      const killGroup = () => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
        if (unit) void stopScope(unit);
      };
      signal.addEventListener('abort', killGroup, { once: true });
      let exitCode: number | null = null;
      child.on('exit', (code) => {
        exitCode = code;
        killGroup();
      });
      child.on('error', (err) => {
        log.warn('Shell command failed to start', { sessionId, error: toError(err).message });
        resolve({
          command,
          stdout: '',
          stderr: `Failed to start: ${toError(err).message}`,
          exitCode: null,
        });
      });
      // Only once the pipes close is all the output read.
      child.on('close', () => {
        signal.removeEventListener('abort', killGroup);
        resolve(
          signal.aborted
            ? null
            : { command, stdout: stdout.toString(), stderr: stderr.toString(), exitCode }
        );
      });
    });
  } finally {
    run.end();
  }
}
