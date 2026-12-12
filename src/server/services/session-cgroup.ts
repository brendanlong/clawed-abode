import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { writeFile, chmod, mkdir, access, rename } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { join } from 'node:path';
import { env } from '@/lib/env';
import { createLogger, toError } from '@/lib/logger';
import {
  childScopePattern,
  SESSION_SCOPE_LAUNCHER,
  SESSIONS_SLICE,
  sessionsSliceProperties,
  type SessionsSliceLimits,
} from '@/lib/session-scope';

const execFileAsync = promisify(execFile);
const log = createLogger('session-cgroup');

/**
 * Generated scripts live in this instance's own data dir, not a per-user path:
 * the prod server, dev servers, and integration tests share the host user, and
 * each must run its own checkout's launcher. Not /tmp: world-writable and reaped.
 */
const LAUNCHER_DIR = join(process.cwd(), 'data');

/** Resolved config needed to launch a session inside a systemd user scope. */
export interface SessionScopeConfig {
  /** Path to the launcher script (set as SDK `pathToClaudeCodeExecutable`). */
  launcherPath: string;
  /** Absolute path to the real Claude CLI binary the launcher execs. */
  claudeBin: string;
}

/**
 * Resolve the native Claude CLI binary the SDK would spawn by default, from the
 * SDK's own module context (the platform package is an optionalDependency of the
 * SDK, not hoisted to the app's node_modules). Mirrors the SDK's own selection:
 * `@anthropic-ai/claude-agent-sdk-<platform>-<arch>[-musl]`. Returns null if it
 * can't be resolved or isn't executable — the caller then launches the CLI the
 * SDK's own way (no scope), so a bad guess never breaks sessions.
 */
async function resolveClaudeBinary(): Promise<string | null> {
  try {
    // Anchor resolution at the app root (where node_modules lives), not
    // import.meta.url — in a bundled/Turbopack prod build the module may live
    // under .next/, from which the SDK package might not resolve.
    const req = createRequire(join(process.cwd(), 'package.json'));
    const sdkReq = createRequire(req.resolve('@anthropic-ai/claude-agent-sdk'));
    let libc = '';
    try {
      // glibcVersionRuntime is present on glibc, absent on musl.
      const report = process.report?.getReport() as
        { header?: { glibcVersionRuntime?: string } } | undefined;
      if (report && !report.header?.glibcVersionRuntime) libc = '-musl';
    } catch {
      // Assume glibc if the report is unavailable.
    }
    const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${libc}`;
    const bin = sdkReq.resolve(`${pkg}/claude`);
    await access(bin, fsConstants.X_OK);
    return bin;
  } catch (err) {
    log.warn('Could not resolve the Claude CLI binary; sessions run without a cgroup scope', {
      error: toError(err).message,
    });
    return null;
  }
}

let claudeBinPromise: Promise<string | null> | null = null;

/** The resolved Claude CLI binary, probed once and memoized (path is stable). */
function getClaudeBinary(): Promise<string | null> {
  if (!claudeBinPromise) claudeBinPromise = resolveClaudeBinary();
  return claudeBinPromise;
}

/**
 * Ensure the launcher script exists at its app-owned path and return it (or null
 * if it can't be written). Not memoized — cheap and re-verified per establishment
 * so a manually deleted / never-created launcher self-heals rather than bricking
 * every session with a spawn ENOENT. Whether systemd is actually usable is
 * decided at runtime *inside* the launcher (see SESSION_SCOPE_LAUNCHER), so this
 * only guarantees the file is present.
 */
async function ensureSessionLauncher(): Promise<string | null> {
  try {
    return await writeGeneratedScript('session-launcher.sh', SESSION_SCOPE_LAUNCHER);
  } catch (err) {
    log.warn('Could not write the session-scope launcher; session runs unwrapped', {
      error: toError(err).message,
    });
    return null;
  }
}

/**
 * Write an executable script into the app's script dir and return its path.
 * Atomic (temp file + rename), since sessions establishing together rewrite the
 * same script while others may be running it: a reader sees the old or the new
 * file, never a truncated one.
 */
async function writeGeneratedScript(name: string, content: string): Promise<string> {
  await mkdir(LAUNCHER_DIR, { recursive: true, mode: 0o700 });
  const path = join(LAUNCHER_DIR, name);
  const temp = join(LAUNCHER_DIR, `.${name}.${randomBytes(6).toString('hex')}`);
  await writeFile(temp, content, { mode: 0o755 });
  await chmod(temp, 0o755);
  await rename(temp, path);
  return path;
}

/**
 * Config to launch a session inside a cgroup scope, or null when unavailable (no
 * resolvable CLI binary, or the launcher can't be written) — the caller then
 * launches the session normally. Note: whether a scope is *actually* created is
 * decided at runtime by the launcher's own probe, so on a host without a usable
 * systemd user scope this still returns a config but the launcher runs the CLI
 * unwrapped.
 */
export async function getSessionScopeConfig(): Promise<SessionScopeConfig | null> {
  const claudeBin = await getClaudeBinary();
  if (!claudeBin) return null;
  const launcherPath = await ensureSessionLauncher();
  if (!launcherPath) return null;
  return { launcherPath, claudeBin };
}

/** A short random suffix distinguishing scope units across establishments. */
export function sessionScopeNonce(): string {
  return randomBytes(8).toString('hex');
}

/**
 * Replace the resource limits on a slice. Reverting first matters: systemd keeps
 * a percentage and an absolute size for the same property in separate drop-ins,
 * and a stale percentage one wins. Best-effort: on failure sessions still run,
 * just uncapped.
 */
export async function applySessionsSliceLimits(
  slice: string,
  limits: SessionsSliceLimits
): Promise<void> {
  try {
    await execFileAsync('systemctl', ['--user', 'revert', slice], { timeout: 10000 });
    await execFileAsync(
      'systemctl',
      ['--user', 'set-property', '--runtime', slice, ...sessionsSliceProperties(limits)],
      { timeout: 10000 }
    );
  } catch (err) {
    log.warn('Could not set resource limits on the sessions slice; sessions run uncapped', {
      slice,
      error: toError(err).message,
    });
  }
}

let sessionsSliceLimitsPromise: Promise<void> | null = null;

/**
 * Apply the env-configured limits to {@link SESSIONS_SLICE}, once per process:
 * `revert` reloads the user manager (~1s), too slow for every establishment.
 */
export function ensureSessionsSliceLimits(): Promise<void> {
  if (!sessionsSliceLimitsPromise) {
    sessionsSliceLimitsPromise = applySessionsSliceLimits(SESSIONS_SLICE, {
      memoryMax: env.SESSIONS_MEMORY_MAX,
      memorySwapMax: env.SESSIONS_MEMORY_SWAP_MAX,
      cpuQuota: env.SESSIONS_CPU_QUOTA,
    });
  }
  return sessionsSliceLimitsPromise;
}

/**
 * Stop a session's systemd scope, cgroup-killing its whole process tree (incl.
 * daemonized double-forks), and its child scopes. Best-effort and idempotent: a
 * missing/already-stopped unit is fine. Called on session teardown (stop /
 * delete / shutdown) and by the crash reaper.
 */
export async function stopSessionScope(unitName: string): Promise<void> {
  await stopScope(childScopePattern(unitName));
  await stopScope(unitName);
}

/** Stop a scope unit, or every loaded unit matching a glob. */
export async function stopScope(unit: string): Promise<void> {
  try {
    await execFileAsync('systemctl', ['--user', 'stop', unit], { timeout: 15000 });
  } catch (err) {
    // Non-zero when the unit is already gone (the common case — the session may
    // have run unwrapped), so this is debug, not an error.
    log.debug('stopScope: stop returned non-zero (unit likely already gone)', {
      unit,
      error: toError(err).message,
    });
  }
  try {
    await execFileAsync('systemctl', ['--user', 'reset-failed', unit], { timeout: 5000 });
  } catch {
    // reset-failed is cleanup only.
  }
}

/** Journal catalog id of the user manager's "systemd-oomd killed N process(es) in this unit". */
const OOMD_KILL_MESSAGE_ID = 'd989611b15e44c9dbf31e3c81256e4ed';

/**
 * Whether systemd-oomd killed processes in a scope. Call after the scope has
 * stopped: stopping waits for the manager to finish with the unit, and the
 * manager logs the kill before that. False when the journal can't be read.
 */
export async function wasKilledByOomd(unit: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'journalctl',
      [
        '--user',
        '--quiet',
        '--no-pager',
        '--output=cat',
        `USER_UNIT=${unit}`,
        `MESSAGE_ID=${OOMD_KILL_MESSAGE_ID}`,
      ],
      { timeout: 15000 }
    );
    return stdout.trim() !== '';
  } catch (err) {
    log.warn('Could not read the journal to check for a systemd-oomd kill', {
      unit,
      error: toError(err).message,
    });
    return false;
  }
}
