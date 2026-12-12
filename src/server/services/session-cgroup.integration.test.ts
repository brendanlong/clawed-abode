import { describe, it, expect } from 'vitest';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, chmod, readFile, rm, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  childScopeUnitName,
  CLAUDE_BIN_ENV,
  SESSION_SCOPE_ENV,
  SESSION_SCOPE_LAUNCHER,
  SESSIONS_SLICE_ENV,
  sessionScopeUnitName,
} from '@/lib/session-scope';
import {
  applySessionsSliceLimits,
  getSessionScopeConfig,
  stopScope,
  stopSessionScope,
  wasKilledByOomd,
} from './session-cgroup';

const execFileAsync = promisify(execFile);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await delay(100);
  }
  return false;
}

async function readPid(path: string): Promise<number | null> {
  try {
    const pid = Number.parseInt((await readFile(path, 'utf8')).trim(), 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

async function waitForPid(path: string, timeoutMs: number): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pid = await readPid(path);
    if (pid !== null) return pid;
    await delay(100);
  }
  return null;
}

async function userScopeAvailable(): Promise<boolean> {
  try {
    await execFileAsync(
      'systemd-run',
      ['--user', '--scope', '--collect', '--quiet', '--', 'true'],
      {
        timeout: 5000,
      }
    );
    return true;
  } catch {
    return false;
  }
}

/** Write the launcher plus a fake "CLI" that double-forks a daemon then blocks. */
async function fixtures(dir: string, daemonPidFile: string, ranMarker: string) {
  const launcher = join(dir, 'launcher.sh');
  await writeFile(launcher, SESSION_SCOPE_LAUNCHER, { mode: 0o755 });
  await chmod(launcher, 0o755);

  const fakeCli = join(dir, 'fake-cli');
  await writeFile(
    fakeCli,
    `#!/bin/bash
: > '${ranMarker}'
setsid bash -c 'echo $$ > ${daemonPidFile}; exec sleep 300' </dev/null >/dev/null 2>&1 &
sleep 300 & wait
`,
    { mode: 0o755 }
  );
  await chmod(fakeCli, 0o755);
  return { launcher, fakeCli };
}

describe('session cgroup launcher + teardown (real processes)', () => {
  it('runs the CLI in a scope; stopSessionScope reaps the double-forked daemon', async (ctx) => {
    if (!(await userScopeAvailable())) ctx.skip('systemd user scope unavailable');
    const dir = await mkdtemp(join(tmpdir(), 'ca-sess-scope-'));
    const daemonPidFile = join(dir, 'daemon.pid');
    const ranMarker = join(dir, 'ran');
    const unit = sessionScopeUnitName('itest', 'a1b2c3d4');
    const { launcher, fakeCli } = await fixtures(dir, daemonPidFile, ranMarker);

    const proc = spawn('bash', [launcher], {
      stdio: 'ignore',
      env: { ...process.env, [SESSION_SCOPE_ENV]: unit, [CLAUDE_BIN_ENV]: fakeCli },
    });

    let daemonPid: number | null = null;
    try {
      daemonPid = await waitForPid(daemonPidFile, 8000);
      expect(daemonPid).not.toBeNull();
      expect(isAlive(daemonPid!)).toBe(true);

      // The daemon must be inside our scope's cgroup.
      const cgroup = await readFile(`/proc/${daemonPid}/cgroup`, 'utf8');
      expect(cgroup).toContain(unit);

      await stopSessionScope(unit);

      // A cgroup stop reaps the daemonized grandchild despite the double-fork.
      expect(await waitFor(() => !isAlive(daemonPid!), 10000)).toBe(true);
    } finally {
      if (daemonPid && isAlive(daemonPid)) process.kill(daemonPid, 'SIGKILL');
      proc.kill('SIGKILL');
      await stopSessionScope(unit);
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('stopSessionScope reaps only the named scope, leaving others alive', async (ctx) => {
    if (!(await userScopeAvailable())) ctx.skip('systemd user scope unavailable');
    // Two scoped sessions running concurrently: one is the crash orphan we reap
    // by exact name, the other stands in for a co-tenant's live session that the
    // reap must NOT touch (the bug the old broad glob caused).
    const dirA = await mkdtemp(join(tmpdir(), 'ca-sess-reapA-'));
    const dirB = await mkdtemp(join(tmpdir(), 'ca-sess-reapB-'));
    const pidA = join(dirA, 'daemon.pid');
    const pidB = join(dirB, 'daemon.pid');
    const unitA = sessionScopeUnitName('reap', 'aaaa0000');
    const unitB = sessionScopeUnitName('reap', 'bbbb0000');
    const fixA = await fixtures(dirA, pidA, join(dirA, 'ran'));
    const fixB = await fixtures(dirB, pidB, join(dirB, 'ran'));

    const procA = spawn('bash', [fixA.launcher], {
      stdio: 'ignore',
      env: { ...process.env, [SESSION_SCOPE_ENV]: unitA, [CLAUDE_BIN_ENV]: fixA.fakeCli },
    });
    const procB = spawn('bash', [fixB.launcher], {
      stdio: 'ignore',
      env: { ...process.env, [SESSION_SCOPE_ENV]: unitB, [CLAUDE_BIN_ENV]: fixB.fakeCli },
    });
    let daemonA: number | null = null;
    let daemonB: number | null = null;
    try {
      daemonA = await waitForPid(pidA, 8000);
      daemonB = await waitForPid(pidB, 8000);
      expect(daemonA).not.toBeNull();
      expect(daemonB).not.toBeNull();

      // Reap ONLY scope A by exact name.
      await stopSessionScope(unitA);

      expect(await waitFor(() => !isAlive(daemonA!), 10000)).toBe(true);
      // B was never named, so it (and its daemon) survives.
      expect(isAlive(daemonB!)).toBe(true);
    } finally {
      for (const pid of [daemonA, daemonB]) if (pid && isAlive(pid)) process.kill(pid, 'SIGKILL');
      procA.kill('SIGKILL');
      procB.kill('SIGKILL');
      await stopSessionScope(unitA);
      await stopSessionScope(unitB);
      await rm(dirA, { recursive: true, force: true });
      await rm(dirB, { recursive: true, force: true });
    }
  }, 30000);

  it('stopSessionScope also reaps its child scopes, and no other session’s', async (ctx) => {
    if (!(await userScopeAvailable())) ctx.skip('systemd user scope unavailable');
    const session = sessionScopeUnitName('child', 'aaaa0000');
    const units = {
      own: childScopeUnitName(session, 'c1'),
      other: childScopeUnitName(sessionScopeUnitName('child', 'bbbb0000'), 'c1'),
    };
    const runs = await Promise.all(
      Object.entries(units).map(async ([name, unit]) => {
        const dir = await mkdtemp(join(tmpdir(), `ca-child-${name}-`));
        const pidFile = join(dir, 'daemon.pid');
        const fix = await fixtures(dir, pidFile, join(dir, 'ran'));
        const proc = spawn('bash', [fix.launcher], {
          stdio: 'ignore',
          env: { ...process.env, [SESSION_SCOPE_ENV]: unit, [CLAUDE_BIN_ENV]: fix.fakeCli },
        });
        return { dir, pidFile, proc, unit, daemon: null as number | null };
      })
    );
    try {
      for (const run of runs) run.daemon = await waitForPid(run.pidFile, 8000);
      const [own, other] = runs;
      expect(own.daemon).not.toBeNull();
      expect(other.daemon).not.toBeNull();

      await stopSessionScope(session);

      expect(await waitFor(() => !isAlive(own.daemon!), 10000)).toBe(true);
      expect(isAlive(other.daemon!)).toBe(true);
    } finally {
      for (const run of runs) {
        if (run.daemon && isAlive(run.daemon)) process.kill(run.daemon, 'SIGKILL');
        run.proc.kill('SIGKILL');
        await stopScope(run.unit);
        await rm(run.dir, { recursive: true, force: true });
      }
    }
  }, 30000);

  it('falls back to running the CLI unwrapped when no scope env is set', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ca-sess-fallback-'));
    const ranMarker = join(dir, 'ran');
    const launcher = join(dir, 'launcher.sh');
    await writeFile(launcher, SESSION_SCOPE_LAUNCHER, { mode: 0o755 });
    await chmod(launcher, 0o755);
    const fakeCli = join(dir, 'fake-cli');
    await writeFile(fakeCli, `#!/bin/bash\n: > '${ranMarker}'\n`, { mode: 0o755 });
    await chmod(fakeCli, 0o755);

    try {
      // No SESSION_SCOPE_ENV → launcher execs the CLI directly.
      await execFileAsync('bash', [launcher], {
        env: { ...process.env, [CLAUDE_BIN_ENV]: fakeCli, [SESSION_SCOPE_ENV]: '' },
        timeout: 10000,
      });
      await expect(access(ranMarker)).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20000);

  it('falls back to running the CLI unwrapped when systemd rejects the scope arguments', async (ctx) => {
    if (!(await userScopeAvailable())) ctx.skip('systemd user scope unavailable');
    const dir = await mkdtemp(join(tmpdir(), 'ca-sess-rejected-'));
    const ranMarker = join(dir, 'ran');
    const launcher = join(dir, 'launcher.sh');
    await writeFile(launcher, SESSION_SCOPE_LAUNCHER, { mode: 0o755 });
    const fakeCli = join(dir, 'fake-cli');
    await writeFile(fakeCli, `#!/bin/bash\n: > '${ranMarker}'\n`, { mode: 0o755 });

    try {
      await execFileAsync('bash', [launcher], {
        env: {
          ...process.env,
          [CLAUDE_BIN_ENV]: fakeCli,
          [SESSION_SCOPE_ENV]: sessionScopeUnitName('rejected', 'cccc0000'),
          [SESSIONS_SLICE_ENV]: 'not-a-slice.service',
        },
        timeout: 10000,
      });
      await expect(access(ranMarker)).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20000);
});

async function sliceProperty(slice: string, property: string): Promise<string> {
  const { stdout } = await execFileAsync('systemctl', [
    '--user',
    'show',
    '--value',
    '-p',
    property,
    slice,
  ]);
  return stdout.trim();
}

describe('sessions slice limits (real systemd)', () => {
  it('OOM-kills a runaway process at the slice cap without ending its session', async (ctx) => {
    if (!(await userScopeAvailable())) ctx.skip('systemd user scope unavailable');
    // A throwaway slice, never the real one: its limits are shared by every
    // instance on the host. No dashes, which would leave nested parent slices.
    const slice = `clawed_itest_${randomBytes(4).toString('hex')}.slice`;
    const unit = sessionScopeUnitName('oom', randomBytes(4).toString('hex'));
    const dir = await mkdtemp(join(tmpdir(), 'ca-sess-oom-'));
    const statusFile = join(dir, 'status');
    const launcher = join(dir, 'launcher.sh');
    await writeFile(launcher, SESSION_SCOPE_LAUNCHER, { mode: 0o755 });
    const fakeCli = join(dir, 'fake-cli');
    // `tail` buffers a newline-free stream whole, so this allocates ~400M
    // inside the 100M slice; the CLI itself must outlive the kill.
    await writeFile(
      fakeCli,
      `#!/bin/bash\nhead -c 400M /dev/zero | tail >/dev/null\necho $? > '${statusFile}'\nsleep 300\n`,
      { mode: 0o755 }
    );
    await chmod(fakeCli, 0o755);

    try {
      // A stale percentage drop-in must not outrank the absolute size below.
      await applySessionsSliceLimits(slice, { memoryMax: '50%', memorySwapMax: '0' });
      await applySessionsSliceLimits(slice, {
        memoryMax: '100M',
        memorySwapMax: '0',
        cpuQuota: '150%',
      });
      expect(await sliceProperty(slice, 'MemoryMax')).toBe(String(100 * 1024 * 1024));
      expect(await sliceProperty(slice, 'MemorySwapMax')).toBe('0');
      expect(await sliceProperty(slice, 'CPUQuotaPerSecUSec')).toBe('1.500000s');
      expect(await sliceProperty(slice, 'ManagedOOMMemoryPressure')).toBe('kill');

      const proc = spawn('bash', [launcher], {
        stdio: 'ignore',
        env: {
          ...process.env,
          [SESSION_SCOPE_ENV]: unit,
          [CLAUDE_BIN_ENV]: fakeCli,
          [SESSIONS_SLICE_ENV]: slice,
        },
      });
      try {
        expect(await waitForPid(statusFile, 15000)).toBe(137);
        expect(proc.exitCode).toBeNull();
        const { stdout } = await execFileAsync('systemctl', ['--user', 'is-active', unit]);
        expect(stdout.trim()).toBe('active');
      } finally {
        proc.kill('SIGKILL');
      }

      // Unsetting the CPU quota must clear the cap applied above.
      await applySessionsSliceLimits(slice, { memoryMax: '100M', memorySwapMax: '0' });
      expect(await sliceProperty(slice, 'CPUQuotaPerSecUSec')).toBe('infinity');
    } finally {
      await stopSessionScope(unit);
      await execFileAsync('systemctl', ['--user', 'stop', slice]).catch(() => {});
      await execFileAsync('systemctl', ['--user', 'revert', slice]).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe('wasKilledByOomd (real systemd)', () => {
  async function startScope(): Promise<{ unit: string; cgroup: string }> {
    const unit = sessionScopeUnitName('oomd', randomBytes(4).toString('hex'));
    spawn(
      'systemd-run',
      ['--user', '--scope', '--collect', '--quiet', `--unit=${unit}`, 'sleep', '300'],
      {
        stdio: 'ignore',
      }
    );
    await waitFor(
      () =>
        execFileAsync('systemctl', ['--user', 'is-active', unit]).then(
          () => true,
          () => false
        ),
      10000
    );
    const { stdout } = await execFileAsync('systemctl', [
      '--user',
      'show',
      '--property=ControlGroup',
      '--value',
      unit,
    ]);
    return { unit, cgroup: join('/sys/fs/cgroup', stdout.trim()) };
  }

  it('recognizes a scope systemd-oomd killed', async (ctx) => {
    if (!(await userScopeAvailable())) ctx.skip('systemd user scope unavailable');
    const { unit, cgroup } = await startScope();
    try {
      // What systemd-oomd does: count the kill in an xattr the manager reports
      // on, then kill the whole cgroup.
      await execFileAsync('python3', [
        '-I',
        '-c',
        "import os, sys; os.setxattr(sys.argv[1], 'user.oomd_ooms', b'1')",
        cgroup,
      ]);
      await writeFile(join(cgroup, 'cgroup.kill'), '1');
      await stopScope(unit);
      expect(await wasKilledByOomd(unit)).toBe(true);
    } finally {
      await stopScope(unit);
    }
  }, 20000);

  it('does not mistake an ordinary stop for an oomd kill', async (ctx) => {
    if (!(await userScopeAvailable())) ctx.skip('systemd user scope unavailable');
    const { unit } = await startScope();
    await stopScope(unit);
    expect(await wasKilledByOomd(unit)).toBe(false);
  }, 20000);
});

describe('getSessionScopeConfig', () => {
  it('resolves an existing, executable Claude binary and writes the launcher', async () => {
    // Independent of systemd: the launcher self-probes at runtime, so the config
    // is available whenever the CLI binary resolves (it's installed here + on CI).
    const config = await getSessionScopeConfig();
    expect(config).not.toBeNull();
    await expect(access(config!.claudeBin, fsConstants.X_OK)).resolves.toBeUndefined();
    await expect(access(config!.launcherPath, fsConstants.X_OK)).resolves.toBeUndefined();
  }, 20000);

  it("writes the launcher inside this instance's checkout, not a path shared with other instances", async () => {
    const config = await getSessionScopeConfig();
    expect(config!.launcherPath.startsWith(join(process.cwd(), '/'))).toBe(true);
  }, 20000);
});
