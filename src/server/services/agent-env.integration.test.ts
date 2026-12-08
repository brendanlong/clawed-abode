import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBaseEnv, resetBaseEnvCache } from './agent-env';

// Spawns a real login shell.
describe('getBaseEnv', () => {
  const SENTINEL = 'CLAWED_ABODE_TEST_SERVER_ONLY_VAR';

  beforeEach(() => {
    resetBaseEnvCache();
    process.env[SENTINEL] = 'set-in-server-process';
  });
  afterAll(() => {
    delete process.env[SENTINEL];
  });

  it('captures PATH and HOME from a login shell but not the server process env', async () => {
    const baseEnv = await getBaseEnv();
    expect(baseEnv.PATH).toBeDefined();
    expect(baseEnv.HOME).toBeDefined();
    expect(baseEnv[SENTINEL]).toBeUndefined();
  });

  it("passes on the server's SSH agent", async () => {
    // An empty HOME, so a profile that sets its own SSH_AUTH_SOCK (as this
    // host's does) can't stand in for the server's.
    const home = await mkdtemp(join(tmpdir(), 'agent-env-home-'));
    const saved = { HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK };
    process.env.HOME = home;
    process.env.SSH_AUTH_SOCK = '/run/user/1000/test-agent.sock';
    try {
      expect((await getBaseEnv()).SSH_AUTH_SOCK).toBe('/run/user/1000/test-agent.sock');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(home, { recursive: true, force: true });
    }
  });

  it('caches the result and coalesces concurrent calls', async () => {
    const [first, second] = await Promise.all([getBaseEnv(), getBaseEnv()]);
    expect(first).toBe(second);
    expect(await getBaseEnv()).toBe(first);
  });
});
