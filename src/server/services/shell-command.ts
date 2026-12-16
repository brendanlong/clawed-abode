import { spawn } from 'child_process';
import { createLogger, toError } from '@/lib/logger';
import { processSingleton } from '@/lib/process-singleton';
import {
  CLAUDE_BIN_ENV,
  childScopeUnitName,
  SESSION_SCOPE_ENV,
  SESSIONS_SLICE,
  SESSIONS_SLICE_ENV,
} from '@/lib/session-scope';
import { OutputTail, type ShellCommandResult } from '@/lib/shell-command';
import { sessionScopeNonce, stopScope } from './session-cgroup';

const log = createLogger('shell-command');

/** Matches the CLI's default for how much Bash output the model sees inline. */
const OUTPUT_LIMIT = 30_000;

/** Where and how a session's `!` commands run: like the agent's own Bash tool. */
export interface ShellContext {
  workingDir: string;
  /** The session CLI's env before scope wiring. */
  env: Record<string, string | undefined>;
  /** How the session's CLI is scoped, so a command gets a child scope; null when unscoped. */
  scope: { launcherPath: string; claudeBin: string; sessionScope: string } | null;
}

/** Commands in flight per session, so Stop and teardown can kill them. */
const activeCommands = processSingleton(
  'shell-command.activeCommands',
  () => new Map<string, Set<AbortController>>()
);

export function hasActiveShellCommands(sessionId: string): boolean {
  return (activeCommands.get(sessionId)?.size ?? 0) > 0;
}

/** Kill a session's running commands. Resolves to whether there were any. */
export function abortShellCommands(sessionId: string): boolean {
  const controllers = activeCommands.get(sessionId);
  if (!controllers || controllers.size === 0) return false;
  for (const controller of controllers) controller.abort();
  return true;
}

/**
 * Run a user's `!` command with bash in the session's workspace. It gets a child
 * of the session's scope through the same launcher as the CLI (with bash as the
 * binary), so stopping the session kills it and anything it left running.
 */
export async function runShellCommand(
  sessionId: string,
  ctx: ShellContext,
  command: string
): Promise<ShellCommandResult> {
  const controller = new AbortController();
  const commands = activeCommands.get(sessionId) ?? new Set();
  activeCommands.set(sessionId, commands.add(controller));

  const runEnv = { ...ctx.env };
  const unit = ctx.scope && childScopeUnitName(ctx.scope.sessionScope, sessionScopeNonce());
  if (ctx.scope && unit) {
    runEnv[SESSION_SCOPE_ENV] = unit;
    runEnv[CLAUDE_BIN_ENV] = 'bash';
    runEnv[SESSIONS_SLICE_ENV] = SESSIONS_SLICE;
  }
  const [file, args] = ctx.scope
    ? [ctx.scope.launcherPath, ['-c', command]]
    : ['bash', ['-c', command]];

  log.info('Running shell command', { sessionId });
  try {
    return await new Promise<ShellCommandResult>((resolve) => {
      const stdout = new OutputTail(OUTPUT_LIMIT);
      const stderr = new OutputTail(OUTPUT_LIMIT);
      const child = spawn(file, args, {
        cwd: ctx.workingDir,
        // Next's typing requires NODE_ENV; the agent env deliberately lacks the server's.
        env: runEnv as NodeJS.ProcessEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Its own process group, so an abort kills the whole pipeline.
        detached: true,
      });
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => stdout.append(chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => stderr.append(chunk));
      const kill = () => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      };
      controller.signal.addEventListener('abort', kill, { once: true });
      const finish = (exitCode: number | null) => {
        controller.signal.removeEventListener('abort', kill);
        if (controller.signal.aborted) stderr.append('\n[interrupted]');
        resolve({ command, stdout: stdout.toString(), stderr: stderr.toString(), exitCode });
      };
      child.on('error', (err) => {
        stderr.append(`Failed to start: ${toError(err).message}`);
        finish(null);
      });
      child.on('close', finish);
    });
  } finally {
    commands.delete(controller);
    if (commands.size === 0 && activeCommands.get(sessionId) === commands) {
      activeCommands.delete(sessionId);
    }
    // Anything it backgrounded dies with it, as with the CLI's own `!`.
    if (unit) await stopScope(unit);
  }
}
