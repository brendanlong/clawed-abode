import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { MergedSessionSettings } from './settings-merger';
import { BUILTIN_MCP_SERVER_NAME, builtinToolsPrompt } from '@/lib/builtin-tools';
import { buildLiveMcpServersRecord, buildMcpServersRecord, buildSdkOptions } from './sdk-options';

vi.mock('./agent-env', () => ({
  buildAgentEnv: vi.fn(async (vars: { name: string; value: string }[]) => ({
    PATH: '/bin',
    ...Object.fromEntries(vars.map((v) => [v.name, v.value])),
  })),
}));
const mockWriteMcp = vi.hoisted(() => vi.fn(async (id: string) => `/ws/${id}/mcp-config.json`));
const mockRemoveMcp = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./mcp-config-file', () => ({
  writeSessionMcpConfig: mockWriteMcp,
  removeSessionMcpConfig: mockRemoveMcp,
}));
vi.mock('./session-tmpdir', () => ({
  ensureSessionTmpDir: vi.fn(async (id: string) => `/tmp/clawed-abode/${id}`),
}));
const mockScopeConfig = vi.hoisted(() =>
  vi.fn(async () => null as null | { launcherPath: string; claudeBin: string })
);
const mockApplySliceLimits = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./session-cgroup', () => ({
  getSessionScopeConfig: mockScopeConfig,
  ensureSessionsSliceLimits: mockApplySliceLimits,
  sessionScopeNonce: () => 'nonce',
}));
const mockEnv = vi.hoisted(() => ({
  LLM_PROXY_URL: undefined as string | undefined,
  LLM_PROXY_KEY: undefined as string | undefined,
}));
vi.mock('@/lib/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/env')>()),
  env: mockEnv,
}));
const mockBuildBuiltin = vi.hoisted(() => vi.fn());
vi.mock('./builtin-mcp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./builtin-mcp')>();
  mockBuildBuiltin.mockImplementation(actual.buildBuiltinMcpServer);
  return { ...actual, buildBuiltinMcpServer: mockBuildBuiltin };
});
vi.mock('./input-sanitizer', () => ({ sanitizeToolOutputHook: vi.fn() }));
const mockScheduleRefresh = vi.hoisted(() => vi.fn());
const mockLinkCreated = vi.hoisted(() => vi.fn());
vi.mock('./session-branch-pr', () => ({
  scheduleBranchPrRefresh: mockScheduleRefresh,
  linkCreatedPullRequests: mockLinkCreated,
}));

const settings = (overrides: Partial<MergedSessionSettings> = {}): MergedSessionSettings => ({
  systemPrompt: 'prompt',
  envVars: [],
  mcpServers: [],
  claudeModel: undefined,
  advisorModel: null,
  claudeApiKey: undefined,
  settingSources: ['project'],
  builtinTools: null,
  permissionMode: 'auto',
  ...overrides,
});

const waitForUserInput = vi.fn(async (): Promise<PermissionResult> => ({
  behavior: 'deny',
  message: 'no',
}));
const recordSanitization = vi.fn();
const isMcpToolBlocked = vi.fn((toolId: string) => toolId === 'mcp__todo__delete');

const build = (
  s: MergedSessionSettings,
  resumeId: string | null = null,
  agentName: string | null = 'math-fable-d37e'
) =>
  buildSdkOptions({
    sessionId: 'sid',
    agentName,
    sessionNameIsDefault: true,
    workingDir: '/w',
    settings: s,
    resumeId,
    waitForUserInput,
    recordSanitization,
    isMcpToolBlocked,
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.LLM_PROXY_URL = undefined;
  mockEnv.LLM_PROXY_KEY = undefined;
});

describe('buildMcpServersRecord', () => {
  it('maps stdio and http/sse servers to the SDK shape, omitting empty maps', () => {
    expect(buildMcpServersRecord([])).toBeUndefined();
    expect(
      buildMcpServersRecord([
        { name: 's', type: 'stdio', command: 'node', args: ['a.js'], env: { K: 'v' } },
        { name: 'b', type: 'stdio', command: 'bare' },
        {
          name: 'h',
          type: 'sse',
          url: 'https://x',
          headers: { A: 'b' },
          toolFilter: { allowed: ['get'], hidden: ['put'] },
        },
      ])
    ).toEqual({
      s: { command: 'node', args: ['a.js'], env: { K: 'v' } },
      b: { command: 'bare' },
      h: { type: 'sse', url: 'https://x', headers: { A: 'b' } },
    });
  });
});

describe('buildSdkOptions', () => {
  it('uses sessionId for a fresh session and resumes the given conversation otherwise, keeping cwd', async () => {
    const fresh = (await build(settings())).options;
    expect(fresh).toMatchObject({
      sessionId: 'sid',
      cwd: '/w',
      permissionMode: 'auto',
    });
    expect((await build(settings({ permissionMode: 'bypassPermissions' }))).options).toMatchObject({
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
    });
    expect(fresh.resume).toBeUndefined();
    const resumed = (await build(settings(), 'post-clear-id')).options;
    expect(resumed.resume).toBe('post-clear-id');
    expect(resumed.sessionId).toBeUndefined();
  });

  // The SDK's systemPrompt.snapshot default flipped to true in 0.3.266: a recorded
  // prompt is replayed verbatim through every resume, so an edited system prompt
  // would never reach a session that has history. doc/settings.md promises it takes
  // effect on Stop->Start, which only holds while we opt out explicitly.
  it('renders the appended system prompt fresh rather than letting the SDK record it', async () => {
    for (const resumeId of [null, 'sid']) {
      const { options } = await build(settings(), resumeId);
      expect(options.systemPrompt).toEqual({
        type: 'preset',
        preset: 'claude_code',
        append: 'prompt',
        snapshot: false,
      });
    }
  });

  it('passes MCP servers via a config file path and removes a stale file when there are none', async () => {
    const withMcp = (
      await build(settings({ mcpServers: [{ name: 's', type: 'stdio', command: 'node' }] }))
    ).options;
    expect(withMcp.extraArgs).toEqual({
      'replay-user-messages': null,
      'mcp-config': '/ws/sid/mcp-config.json',
    });
    expect(withMcp.mcpServers).toBeUndefined();
    expect(mockRemoveMcp).not.toHaveBeenCalled();

    const without = (await build(settings())).options;
    expect(without.extraArgs).toEqual({ 'replay-user-messages': null });
    expect(mockRemoveMcp).toHaveBeenCalledWith('sid');
  });

  it('appends the built-in tools prompt only when the tools are enabled', async () => {
    const append = async (s: MergedSessionSettings) => {
      const { systemPrompt } = (await build(s)).options;
      return typeof systemPrompt === 'object' && 'append' in systemPrompt
        ? systemPrompt.append
        : undefined;
    };
    expect(await append(settings({ builtinTools: 'basic' }))).toBe(
      `prompt\n\n${builtinToolsPrompt('basic', true)}`
    );
    expect(await append(settings({ builtinTools: null }))).toBe('prompt');
  });

  it('registers the built-in server in-process only when enabled, keeping configured servers in the file', async () => {
    const enabled = await build(
      settings({
        builtinTools: 'basic',
        mcpServers: [{ name: 's', type: 'stdio', command: 'node' }],
      })
    );
    expect(Object.keys(enabled.options.mcpServers ?? {})).toEqual(['clawed-abode']);
    expect(enabled.options.mcpServers?.['clawed-abode']).toMatchObject({ type: 'sdk' });
    expect(enabled.builtinMcpServer).toBe(enabled.options.mcpServers?.['clawed-abode']);
    expect(enabled.options.extraArgs?.['mcp-config']).toBe('/ws/sid/mcp-config.json');

    const disabled = await build(settings({ builtinTools: null }));
    expect(disabled.options.mcpServers).toBeUndefined();
    expect(disabled.builtinMcpServer).toBeNull();
  });

  it('adds the advisor settings arg only when an advisor model is set, alongside the MCP arg', async () => {
    const { options } = await build(
      settings({
        advisorModel: 'claude-x',
        claudeModel: 'opus',
        mcpServers: [{ name: 's', type: 'stdio', command: 'node' }],
      })
    );
    expect(options.model).toBe('opus');
    expect(options.extraArgs).toEqual({
      'replay-user-messages': null,
      'mcp-config': '/ws/sid/mcp-config.json',
      settings: JSON.stringify({ advisorModel: 'claude-x' }),
    });
  });

  it('sends a proxied model through the proxy without any Claude credential or advisor', async () => {
    mockEnv.LLM_PROXY_URL = 'http://proxy';
    mockEnv.LLM_PROXY_KEY = 'sk-proxy';
    const { options } = await build(
      settings({
        claudeModel: 'openai/gpt-6-astra',
        advisorModel: 'claude-x',
        envVars: [
          { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'sk-ant-oat-secret' },
          { name: 'ANTHROPIC_BASE_URL', value: 'http://elsewhere' },
        ],
      })
    );
    expect(options.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://proxy',
      ANTHROPIC_AUTH_TOKEN: 'sk-proxy',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'openai/gpt-6-astra',
    });
    expect(options.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(options.model).toBe('openai/gpt-6-astra');
    expect(options.extraArgs).not.toHaveProperty('settings');
  });

  it("points the agent's TMPDIR at the session's own temp dir", async () => {
    const { options } = await build(
      settings({ envVars: [{ name: 'TMPDIR', value: '/somewhere-shared' }] })
    );
    expect(options.env).toMatchObject({ TMPDIR: '/tmp/clawed-abode/sid' });
  });

  it('refuses a proxied model when no proxy is configured', async () => {
    await expect(build(settings({ claudeModel: 'openai/gpt-6-astra' }))).rejects.toThrow(
      /LLM_PROXY_URL/
    );
  });

  it('leaves a Claude model off the proxy even when one is configured', async () => {
    mockEnv.LLM_PROXY_URL = 'http://proxy';
    const { options } = await build(settings({ claudeModel: 'opus' }));
    expect(options.env).not.toHaveProperty('ANTHROPIC_BASE_URL');
  });

  it('gives a Claude session the gpt_agent tool when a proxy is configured', async () => {
    mockEnv.LLM_PROXY_URL = 'http://proxy';
    mockScopeConfig.mockResolvedValueOnce({ launcherPath: '/l.sh', claudeBin: '/claude' });
    const { options, sessionScope } = await build(settings({ claudeModel: 'opus' }));
    expect(options.mcpServers).toHaveProperty(BUILTIN_MCP_SERVER_NAME);
    expect(mockBuildBuiltin).toHaveBeenCalledWith('sid', {
      level: null,
      gpt: {
        sessionId: 'sid',
        workingDir: '/w',
        settingSources: ['project'],
        env: expect.objectContaining({ PATH: '/bin' }),
        scope: { launcherPath: '/l.sh', claudeBin: '/claude', sessionScope },
      },
      images: { sessionId: 'sid', workingDir: '/w' },
    });
  });

  it('gives no gpt_agent tool without a proxy or to a proxied session', async () => {
    await build(settings({ claudeModel: 'opus' }));
    expect(mockBuildBuiltin).toHaveBeenLastCalledWith('sid', {
      level: null,
      gpt: null,
      images: null,
    });

    mockEnv.LLM_PROXY_URL = 'http://proxy';
    await build(settings({ claudeModel: 'openai/gpt-6-astra' }));
    expect(mockBuildBuiltin).toHaveBeenLastCalledWith(
      'sid',
      expect.objectContaining({ gpt: null })
    );
  });

  it('gives every session the generate_image tool when a proxy is configured', async () => {
    mockEnv.LLM_PROXY_URL = 'http://proxy';
    await build(settings({ claudeModel: 'openai/gpt-6-astra' }));
    expect(mockBuildBuiltin).toHaveBeenLastCalledWith(
      'sid',
      expect.objectContaining({ images: { sessionId: 'sid', workingDir: '/w' } })
    );
  });

  it('echoes injected user messages so messages from other sessions can be persisted', async () => {
    const { options } = await build(settings());
    expect(options.extraArgs).toMatchObject({ 'replay-user-messages': null });
  });

  it('registers the agent name for cross-session messaging', async () => {
    const { options } = await build(settings());
    expect(options.env).toMatchObject({ CLAUDE_CODE_SESSION_NAME: 'math-fable-d37e' });
    const unnamed = (await build(settings(), null, null)).options;
    expect(unnamed.env).not.toHaveProperty('CLAUDE_CODE_SESSION_NAME');
  });

  it('wires the systemd scope launcher and returns the unit for the runner to record', async () => {
    mockScopeConfig.mockResolvedValueOnce({ launcherPath: '/l.sh', claudeBin: '/claude' });
    const { options, sessionScope } = await build(settings());
    expect(options.pathToClaudeCodeExecutable).toBe('/l.sh');
    expect(sessionScope).toMatch(/nonce/);
    expect(options.env).toMatchObject({
      CLAWED_SESSION_SCOPE: sessionScope,
      CLAWED_CLAUDE_BIN: '/claude',
      CLAWED_SESSIONS_SLICE: 'clawed-sessions.slice',
    });
    expect(mockApplySliceLimits).toHaveBeenCalled();
  });

  it('leaves the scope unset when cgroup scoping is unavailable', async () => {
    mockApplySliceLimits.mockClear();
    const { options, sessionScope } = await build(settings());
    expect(mockApplySliceLimits).not.toHaveBeenCalled();
    expect(sessionScope).toBeNull();
    expect(options.pathToClaudeCodeExecutable).toBeUndefined();
  });

  it('canUseTool parks interactive tools as questions and every other call as a permission request', async () => {
    const { options } = await build(settings());
    type ToolContext = Parameters<NonNullable<typeof options.canUseTool>>[2];
    const signal = new AbortController().signal;
    const ctx = (toolUseID: string, extra: Partial<ToolContext> = {}) =>
      ({ toolUseID, signal, requestId: 'r', ...extra }) as ToolContext;

    const answered = await options.canUseTool!('AskUserQuestion', { questions: [] }, ctx('t1'));
    expect(waitForUserInput).toHaveBeenLastCalledWith(
      {
        kind: 'interactive',
        toolName: 'AskUserQuestion',
        toolUseId: 't1',
        input: { questions: [] },
      },
      signal
    );
    expect(answered).toEqual({ behavior: 'deny', message: 'no' });

    await options.canUseTool!(
      'Bash',
      { command: 'git push --force' },
      ctx('t2', {
        title: 'Claude wants to run git push',
        decisionReason: 'Force push',
        agentID: 'a1',
      })
    );
    expect(waitForUserInput).toHaveBeenLastCalledWith(
      {
        kind: 'permission',
        toolUseId: 't2',
        toolName: 'Bash',
        input: { command: 'git push --force' },
        title: 'Claude wants to run git push',
        description: null,
        reason: 'Force push',
        agentId: 'a1',
      },
      signal
    );
  });

  it("canUseTool denies Claude Code's dangerous-rm asks back to the agent unless an ask rule forced them", async () => {
    const { options } = await build(settings());
    type ToolContext = Parameters<NonNullable<typeof options.canUseTool>>[2];
    const signal = new AbortController().signal;
    const decisionReason =
      'Dangerous rm operation on possibly-empty variable path: $TMPDIR/*.cnt in `rm -f $TMPDIR/*.cnt`';
    const ctx = (extra: Partial<ToolContext> = {}) =>
      ({ toolUseID: 't', signal, requestId: 'r', decisionReason, ...extra }) as ToolContext;
    waitForUserInput.mockClear();

    const denied = await options.canUseTool!('Bash', { command: 'rm -f $TMPDIR/*.cnt' }, ctx());
    expect(denied).toMatchObject({ behavior: 'deny' });
    expect(denied).toHaveProperty('message', expect.stringContaining(decisionReason));
    expect(denied).toHaveProperty('message', expect.stringContaining('${VAR:?}'));
    expect(waitForUserInput).not.toHaveBeenCalled();

    await options.canUseTool!(
      'Bash',
      { command: 'rm -f $TMPDIR/*.cnt' },
      ctx({ matchedAskRule: { source: 'projectSettings', toolName: 'Bash' } })
    );
    expect(waitForUserInput).toHaveBeenCalledOnce();
  });

  it('schedules a branch/PR refresh after a tool call that may change them', async () => {
    const { options } = await build(settings());
    const hooks = options.hooks!.PostToolUse![0].hooks;
    const runHooks = (tool_name: string, command: string, stdout = '') =>
      Promise.all(
        hooks.map((hook) =>
          hook(
            {
              hook_event_name: 'PostToolUse',
              tool_name,
              tool_input: { command },
              tool_response: { stdout, stderr: '', interrupted: false },
              tool_use_id: 't1',
              session_id: 'sid',
              transcript_path: '',
              cwd: '/w',
            },
            't1',
            { signal: new AbortController().signal }
          )
        )
      );

    await runHooks('Bash', 'git status');
    expect(mockScheduleRefresh).not.toHaveBeenCalled();

    await runHooks('Bash', 'git push -u origin HEAD');
    expect(mockScheduleRefresh).toHaveBeenCalledWith('sid', '/w', true);

    mockScheduleRefresh.mockClear();
    await runHooks('mcp__GitHub__merge_pull_request', '');
    expect(mockScheduleRefresh).toHaveBeenCalledWith('sid', '/w', false);
    expect(mockLinkCreated).not.toHaveBeenCalled();

    await runHooks('Bash', 'gh pr create --fill', 'https://github.com/o/r/pull/3\n');
    expect(mockLinkCreated).toHaveBeenCalledWith('sid', [{ repoFullName: 'o/r', number: 3 }]);
  });
});

describe('MCP tool filtering', () => {
  it('denies a blocked MCP tool before it runs and lets everything else through', async () => {
    const { options } = await build(settings());
    const [hook] = options.hooks!.PreToolUse![0].hooks;
    const preToolUse = (tool_name: string) =>
      hook(
        {
          hook_event_name: 'PreToolUse',
          tool_name,
          tool_input: {},
          tool_use_id: 't1',
          session_id: 'sid',
          transcript_path: '',
          cwd: '/w',
        },
        't1',
        { signal: new AbortController().signal }
      );

    expect(await preToolUse('mcp__todo__delete')).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(await preToolUse('mcp__todo__list')).toEqual({});
    expect(await preToolUse('Bash')).toEqual({});
  });
});

describe('buildLiveMcpServersRecord', () => {
  it('keeps the bound built-in server alongside the configured ones so a live update never drops it', async () => {
    const { builtinMcpServer } = await build(settings({ builtinTools: 'manage' }));
    const servers = [{ name: 's', type: 'stdio' as const, command: 'node' }];

    expect(buildLiveMcpServersRecord(servers, builtinMcpServer)).toEqual({
      s: { command: 'node' },
      'clawed-abode': builtinMcpServer,
    });
    expect(buildLiveMcpServersRecord([], null)).toEqual({});
  });
});
