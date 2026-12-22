/**
 * Integration test for the persistent streaming-query runner.
 *
 * Drives runSessionLoop with an INJECTED fake SDK query (no real SDK/auth) against
 * a real in-memory SQLite DB, exercising the behaviors that matter for the
 * refactor: multi-turn over one persistent query, background tasks surviving a
 * turn, two-axis status emission, sequence integrity, and clean teardown.
 */

import { isDeepStrictEqual } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, afterEach } from 'vitest';
import type {
  CanUseTool,
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { setupTestDb, teardownTestDb, testPrisma, clearTestDb } from '@/test/setup-test-db';
import { waitFor } from '@/test/wait-for';

const mockSseEvents = vi.hoisted(() => ({
  emitNewMessage: vi.fn(),
  emitTokenUsage: vi.fn(),
  emitClaudeRunning: vi.fn(),
  emitClaudeRetry: vi.fn(),
  emitBackgroundTasks: vi.fn(),
  emitPendingMessages: vi.fn(),
  emitMessageRemoved: vi.fn(),
  emitCommands: vi.fn(),
  emitSessionUpdate: vi.fn(),
  emitAttention: vi.fn(),
  emitPermissionRequests: vi.fn(),
}));
vi.mock('./events', () => ({ sseEvents: mockSseEvents }));

// Uploads: resolve stored names to paths. Default passthrough; a test overrides it
// to reject, to exercise the non-destructive flush/idle-send error paths.
const mockResolveUploadPaths = vi.hoisted(() =>
  vi.fn(async (_id: string, names: string[]) => names)
);
vi.mock('./uploads', () => ({ resolveUploadPaths: mockResolveUploadPaths }));

vi.mock('./github', () => ({
  fetchPullRequestForBranch: vi.fn().mockResolvedValue(undefined),
  fetchChecks: vi.fn().mockResolvedValue(null),
}));

vi.mock('./worktree-manager', () => ({
  getCurrentBranch: vi.fn().mockResolvedValue(null),
  getSessionWorkingDir: vi.fn(() => '/tmp/spike-runner-test'),
}));

const baseSettings = {
  systemPrompt: 'test prompt',
  envVars: [],
  mcpServers: [],
  claudeModel: undefined as string | undefined,
  effortLevel: null as AppEffortLevel | null,
  advisorModel: null as string | null,
  claudeApiKey: undefined,
  settingSources: ['project'] as ('user' | 'project' | 'local')[],
  builtinTools: null,
  permissionMode: 'auto' as const,
};

// Stub the MCP config file writer so the wiring test doesn't touch the real
// filesystem; it returns a deterministic path to assert extraArgs against.
const mockWriteSessionMcpConfig = vi.hoisted(() =>
  vi.fn(async (sessionId: string) => `/tmp/worktrees/${sessionId}/mcp-config.json`)
);
const mockRemoveSessionMcpConfig = vi.hoisted(() => vi.fn(async (_sessionId: string) => {}));
vi.mock('./mcp-config-file', () => ({
  writeSessionMcpConfig: mockWriteSessionMcpConfig,
  removeSessionMcpConfig: mockRemoveSessionMcpConfig,
}));

// Keep the real mcpServersEqual (applyLiveSettings uses it); only stub the loader.
vi.mock('./settings-merger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./settings-merger')>();
  return {
    ...actual,
    loadMergedSessionSettings: vi.fn().mockResolvedValue({ ...baseSettings }),
  };
});

// Mock session-cgroup so the runner's scope wiring is observable and the other
// tests don't touch real systemd. getSessionScopeConfig returns a fake config
// (so buildSdkOptions sets state.sessionScope), the nonce is fixed for a
// deterministic unit name, and stopSessionScope is a spy.
const mockStopSessionScope = vi.hoisted(() => vi.fn(async (_unit: string) => {}));
const mockWasKilledByOomd = vi.hoisted(() => vi.fn(async (_unit: string) => false));
vi.mock('./session-cgroup', () => ({
  wasKilledByOomd: mockWasKilledByOomd,
  getSessionScopeConfig: vi.fn(async () => ({
    launcherPath: '/fake/launcher.sh',
    claudeBin: '/fake/claude',
  })),
  ensureSessionsSliceLimits: vi.fn(async () => {}),
  sessionScopeNonce: vi.fn(() => 'testnonce'),
  stopSessionScope: mockStopSessionScope,
}));

// The real runner spawns bash under the (fake) launcher; its own integration test covers that.
const mockRunShellCommand = vi.hoisted(() =>
  vi.fn(
    async (
      _sessionId: string,
      _ctx: unknown,
      command: string
    ): Promise<ShellCommandResult | null> => ({
      command,
      stdout: 'ran\n',
      stderr: '',
      exitCode: 0,
    })
  )
);
vi.mock('./shell-command', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./shell-command')>()),
  runShellCommand: mockRunShellCommand,
}));

import { createPushable } from '@/lib/pushable';
import { resetEnvCache } from '@/lib/env';
import { resetBaseEnvCache } from './agent-env';
import { sessionScopeUnitName } from '@/lib/session-scope';
import { partialMessageId } from '@/lib/message-cache';
import { parseShellCommandPrompt, type ShellCommandResult } from '@/lib/shell-command';
import type { PartialAssistantMessage } from './stream-accumulator';
import type { AppEffortLevel } from '@/lib/effort';

// Imported dynamically in beforeAll (after setupTestDb sets DATABASE_URL), since
// claude-runner pulls in @/lib/prisma at module load.
let sendUserMessage: typeof import('./claude-runner').sendUserMessage;
let runUserShellCommand: typeof import('./claude-runner').runUserShellCommand;
let getLiveSessionState: typeof import('./claude-runner').getLiveSessionState;
let interruptClaude: typeof import('./claude-runner').interruptClaude;
let stopSession: typeof import('./claude-runner').stopSession;
let isClaudeRunning: typeof import('./claude-runner').isClaudeRunning;
let stopBackgroundTask: typeof import('./claude-runner').stopBackgroundTask;
let insertMessage: typeof import('./message-store').insertMessage;
let reapOrphanedSessionScopes: typeof import('./claude-runner').reapOrphanedSessionScopes;
let reviveRunningSessions: typeof import('./claude-runner').reviveRunningSessions;
let reviveSession: typeof import('./claude-runner').reviveSession;
let stopAllSessions: typeof import('./claude-runner').stopAllSessions;
let _resetShutdown: typeof import('./claude-runner')._resetShutdown;
let _setQueryFactory: typeof import('./claude-runner')._setQueryFactory;
let submitLiveToolResponse: typeof import('./claude-runner').submitLiveToolResponse;
let respondToPermissionRequest: typeof import('./claude-runner').respondToPermissionRequest;
let refreshSessionSettings: typeof import('./claude-runner').refreshSessionSettings;
let refreshAllSessionSettings: typeof import('./claude-runner').refreshAllSessionSettings;
let deliverAppMessage: typeof import('./claude-runner').deliverAppMessage;
let notifyUser: typeof import('./claude-runner').notifyUser;
let mockLoadSettings: ReturnType<
  typeof vi.mocked<typeof import('./settings-merger').loadMergedSessionSettings>
>;

// --- fake SDK query ----------------------------------------------------------
function makeFakeQuery() {
  const out = createPushable<SDKMessage>();
  const inputs: SDKUserMessage[] = [];
  const setModel = vi.fn(async () => {});
  const setPermissionMode = vi.fn(async (_mode: string) => {});
  const setMcpServers = vi.fn(async () => {});
  // Records how many prompts had reached the CLI when the settings landed.
  const flagSettingsAt: number[] = [];
  const applyFlagSettings = vi.fn(async (_settings: unknown) => {
    flagSettingsAt.push(inputs.length);
  });
  const stopTask = vi.fn(async (_taskId: string) => {});
  // Default: every still-queued command can be pulled back. A test overrides it
  // to model a command the CLI had already dequeued.
  const cancelAsyncMessage = vi.fn(async (_uuid: string) => true);
  const interrupt = vi.fn(async () => {});

  const factory = (params: { prompt: AsyncIterable<SDKUserMessage>; options: unknown }): Query => {
    // Record pushed user messages so we can assert sendUserMessage reached the SDK.
    void (async () => {
      for await (const m of params.prompt) inputs.push(m);
    })();
    return {
      [Symbol.asyncIterator]: () => out.iterable[Symbol.asyncIterator](),
      interrupt,
      close: vi.fn(() => out.close()),
      supportedCommands: vi.fn(async () => []),
      stopTask,
      setModel,
      setPermissionMode,
      setMcpServers,
      applyFlagSettings,
      cancelAsyncMessage,
    } as unknown as Query;
  };

  // Commands reported via `deliver()`, completed after the next top-level result —
  // the real CLI's queued → started → … → result → completed order.
  let delivered = 0;
  const awaitingCompletion: string[] = [];

  return {
    factory,
    emit: (m: SDKMessage) => {
      out.push(m);
      if (m.type !== 'result') return;
      for (const uuid of awaitingCompletion.splice(0)) {
        out.push(commandLifecycle(uuid, 'completed'));
      }
    },
    /** Report every message pushed so far as read by the agent, as the CLI does. */
    deliver: async () => {
      await waitFor(() => inputs.length > delivered);
      for (const { uuid } of inputs.slice(delivered)) {
        out.push(commandLifecycle(uuid!, 'queued'));
        out.push(commandLifecycle(uuid!, 'started'));
        awaitingCompletion.push(uuid!);
      }
      delivered = inputs.length;
    },
    end: () => out.close(),
    inputs,
    setModel,
    setPermissionMode,
    setMcpServers,
    applyFlagSettings,
    flagSettingsAt,
    stopTask,
    cancelAsyncMessage,
    interrupt,
  };
}

// --- message builders --------------------------------------------------------
let uuidCounter = 0;
const nextUuid = () => `uuid-${uuidCounter++}`;

// A zero-width space (invisible), built from a code point so no hidden byte lives
// in this source file. Used to exercise the tool-output sanitizer end to end.
const ZWSP = String.fromCharCode(0x200b);

function toolResultMsg(toolUseId: string, text: string): SDKMessage {
  return {
    type: 'user',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }],
    },
    session_id: 's',
    uuid: nextUuid(),
  } as unknown as SDKMessage;
}

/** The PostToolUse hook the runner wired into the SDK options (real fn). */
type PostToolUseHook = (input: unknown) => Promise<unknown>;
/** Fire the runner's real PostToolUse hook for a Bash call, exactly as the SDK would post-tool. */
async function firePostToolUse(options: unknown, toolUseId: string, stdout: string) {
  const hooks = (options as { hooks?: { PostToolUse?: Array<{ hooks: PostToolUseHook[] }> } }).hooks
    ?.PostToolUse;
  const hook = hooks?.[0]?.hooks?.[0];
  if (!hook) throw new Error('PostToolUse hook not wired into options');
  await hook({
    hook_event_name: 'PostToolUse',
    session_id: 's',
    transcript_path: '/tmp/t.jsonl',
    cwd: '/tmp/spike-runner-test',
    tool_name: 'Bash',
    tool_input: {},
    tool_response: { stdout, stderr: '', interrupted: false, isImage: false },
    tool_use_id: toolUseId,
  });
}

function assistant(text: string, parent: string | null = null): SDKMessage {
  return {
    type: 'assistant',
    parent_tool_use_id: parent,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    session_id: 's',
    uuid: nextUuid(),
  } as unknown as SDKMessage;
}
function result(subtype = 'success'): SDKMessage {
  return { type: 'result', subtype, session_id: 's', uuid: nextUuid() } as unknown as SDKMessage;
}
function messageStart(parent: string | null = null): SDKMessage {
  return {
    type: 'stream_event',
    parent_tool_use_id: parent,
    event: { type: 'message_start' },
    session_id: 's',
    uuid: nextUuid(),
  } as unknown as SDKMessage;
}
function messageDelta(stopReason: string | null, parent: string | null = null): SDKMessage {
  return {
    type: 'stream_event',
    parent_tool_use_id: parent,
    event: { type: 'message_delta', delta: { stop_reason: stopReason } },
    session_id: 's',
    uuid: nextUuid(),
  } as unknown as SDKMessage;
}
function streamEvent(event: Record<string, unknown>, parent: string | null = null): SDKMessage {
  return {
    type: 'stream_event',
    parent_tool_use_id: parent,
    event,
    session_id: 's',
    uuid: nextUuid(),
  } as unknown as SDKMessage;
}
const textBlockStart = (parent: string | null = null) =>
  streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }, parent);
const textDelta = (text: string, parent: string | null = null) =>
  streamEvent(
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    parent
  );
// The CLI's per-message delivery report. Not in the SDK's SDKMessage union, so
// it is built (and parsed) structurally — see parseCommandLifecycle.
function commandLifecycle(commandUuid: string, state: string): SDKMessage {
  return {
    type: 'command_lifecycle',
    command_uuid: commandUuid,
    state,
    session_id: 's',
    uuid: nextUuid(),
  } as unknown as SDKMessage;
}
function systemInit(claudeSessionId: string): SDKMessage {
  return {
    type: 'system',
    subtype: 'init',
    cwd: '/tmp/spike-runner-test',
    model: 'claude-opus-5-5',
    session_id: claudeSessionId,
    uuid: nextUuid(),
  } as unknown as SDKMessage;
}
function taskStarted(taskId: string): SDKMessage {
  return {
    type: 'system',
    subtype: 'task_started',
    task_id: taskId,
    description: 'background work',
    session_id: 's',
    uuid: nextUuid(),
  } as unknown as SDKMessage;
}
function taskNotification(taskId: string): SDKMessage {
  return {
    type: 'system',
    subtype: 'task_notification',
    task_id: taskId,
    status: 'completed',
    output_file: '/tmp/o',
    summary: 'done',
    session_id: 's',
    uuid: nextUuid(),
  } as unknown as SDKMessage;
}
/** The SDK's level signal: the full live background-task set (REPLACE semantics). */
function backgroundTasksChanged(...taskIds: string[]): SDKMessage {
  return {
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: taskIds.map((task_id) => ({
      task_id,
      task_type: 'local_agent',
      description: 'background work',
    })),
    session_id: 's',
    uuid: nextUuid(),
  } as unknown as SDKMessage;
}
async function createRunningSession(): Promise<string> {
  const session = await testPrisma.session.create({
    data: { name: 'Test', status: 'running' },
  });
  return session.id;
}

function messagesFor(sessionId: string) {
  return testPrisma.message.findMany({ where: { sessionId }, orderBy: { sequence: 'asc' } });
}

describe('claude-runner persistent streaming loop', () => {
  beforeAll(async () => {
    await setupTestDb();
    const mod = await import('./claude-runner');
    sendUserMessage = mod.sendUserMessage;
    runUserShellCommand = mod.runUserShellCommand;
    getLiveSessionState = mod.getLiveSessionState;
    interruptClaude = mod.interruptClaude;
    stopSession = mod.stopSession;
    isClaudeRunning = mod.isClaudeRunning;
    stopBackgroundTask = mod.stopBackgroundTask;
    insertMessage = (await import('./message-store')).insertMessage;
    reapOrphanedSessionScopes = mod.reapOrphanedSessionScopes;
    reviveRunningSessions = mod.reviveRunningSessions;
    reviveSession = mod.reviveSession;
    stopAllSessions = mod.stopAllSessions;
    _resetShutdown = mod._resetShutdown;
    _setQueryFactory = mod._setQueryFactory;
    submitLiveToolResponse = mod.submitLiveToolResponse;
    respondToPermissionRequest = mod.respondToPermissionRequest;
    refreshSessionSettings = mod.refreshSessionSettings;
    refreshAllSessionSettings = mod.refreshAllSessionSettings;
    deliverAppMessage = mod.deliverAppMessage;
    notifyUser = mod.notifyUser;
    const sm = await import('./settings-merger');
    mockLoadSettings = vi.mocked(sm.loadMergedSessionSettings);
  });
  afterAll(async () => {
    await teardownTestDb();
    _setQueryFactory(null);
  });
  beforeEach(async () => {
    await clearTestDb();
    vi.clearAllMocks();
    uuidCounter = 0;
    mockLoadSettings.mockResolvedValue({ ...baseSettings });
  });

  it('persists a turn and toggles turnActive on/off', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'hello');
    await fake.deliver();
    expect(isClaudeRunning(sessionId)).toBe(true); // optimistic

    fake.emit(messageStart());
    fake.emit(assistant('hi there'));
    fake.emit(result());

    await waitFor(async () => (await messagesFor(sessionId)).length >= 3);
    const msgs = await messagesFor(sessionId);
    expect(msgs.map((m) => m.type)).toEqual(['user', 'assistant', 'result']);
    expect(msgs.map((m) => m.sequence)).toEqual([0, 1, 2]);

    // The user prompt reached the SDK input stream.
    expect(fake.inputs).toHaveLength(1);
    expect(fake.inputs[0].message.content).toBe('hello');

    await waitFor(() => !isClaudeRunning(sessionId));
    expect(mockSseEvents.emitClaudeRunning).toHaveBeenCalledWith(sessionId, true);
    expect(mockSseEvents.emitClaudeRunning).toHaveBeenCalledWith(sessionId, false);

    stopSession(sessionId);
  });

  it('runs a shell command and sends its output to the agent', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await runUserShellCommand(sessionId, 'make build');
    await fake.deliver();

    expect(mockRunShellCommand).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({ workingDir: expect.any(String) }),
      'make build'
    );
    const sent = String(fake.inputs[0].message.content);
    expect(parseShellCommandPrompt(sent)).toEqual({
      command: 'make build',
      stdout: 'ran\n',
      stderr: '',
      exitCode: 0,
    });
    const [persisted] = await messagesFor(sessionId);
    expect(JSON.parse(persisted.content)).toMatchObject({ type: 'user', content: sent });

    stopSession(sessionId);
  });

  it('shows the session running during a shell command, and sends nothing if it was stopped', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();
    let finish: (result: null) => void = () => {};
    mockRunShellCommand.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));

    const send = runUserShellCommand(sessionId, 'sleep 100');
    await waitFor(() => getLiveSessionState(sessionId).running);
    finish(null);

    await expect(send).rejects.toThrow(/stopped/);
    expect(getLiveSessionState(sessionId).running).toBe(false);
    expect(fake.inputs).toHaveLength(0);
    expect(await messagesFor(sessionId)).toHaveLength(0);

    stopSession(sessionId);
  });

  it('sends a prompt starting with ! as plain text', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, '!not a command');
    await fake.deliver();

    expect(mockRunShellCommand).not.toHaveBeenCalled();
    expect(fake.inputs[0].message.content).toBe('!not a command');

    stopSession(sessionId);
  });

  it('tells the agent the user is listening, in both the transcript and the SDK prompt', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'hello', [], { listening: true });
    await fake.deliver();

    const sent = String(fake.inputs[0].message.content);
    expect(sent).toMatch(/listening/i);
    expect(sent.endsWith('hello')).toBe(true);
    const [persisted] = await messagesFor(sessionId);
    expect(JSON.stringify(persisted.content)).toMatch(/listening/i);

    stopSession(sessionId);
  });

  it('flags the session for the user while a question waits, and clears it once answered', async () => {
    const fake = makeFakeQuery();
    let canUseTool: CanUseTool | undefined;
    _setQueryFactory((p) => {
      canUseTool = (p.options as { canUseTool: CanUseTool }).canUseTool;
      return fake.factory(p);
    });
    const sessionId = await createRunningSession();
    await sendUserMessage(sessionId, 'ask me something');
    await fake.deliver();

    const parked = canUseTool!(
      'AskUserQuestion',
      { questions: [{ question: 'Which database?' }] },
      { toolUseID: 'ask-1', signal: new AbortController().signal, requestId: 'req-1' }
    );
    const attentionOf = async () =>
      (await testPrisma.session.findUniqueOrThrow({ where: { id: sessionId } })).attentionSummary;
    await waitFor(async () => (await attentionOf()) === 'Which database?');
    expect(mockSseEvents.emitAttention).toHaveBeenCalledWith(
      sessionId,
      expect.any(String),
      'Which database?'
    );

    expect(
      await submitLiveToolResponse(sessionId, 'ask-1', {
        kind: 'questions',
        answers: { 'Which database?': 'SQLite' },
      })
    ).toBe(true);
    await parked;
    expect(await attentionOf()).toBeNull();

    stopSession(sessionId);
  });

  describe('permission requests', () => {
    async function parkingSession() {
      const fake = makeFakeQuery();
      let canUseTool: CanUseTool | undefined;
      _setQueryFactory((p) => {
        canUseTool = (p.options as { canUseTool: CanUseTool }).canUseTool;
        return fake.factory(p);
      });
      const sessionId = await createRunningSession();
      await sendUserMessage(sessionId, 'deploy it');
      await fake.deliver();
      const ask = (toolUseID: string, command: string, signal = new AbortController().signal) =>
        canUseTool!(
          'Bash',
          { command },
          {
            toolUseID,
            signal,
            requestId: `req-${toolUseID}`,
            title: `Claude wants to run ${command}`,
          }
        );
      return { fake, sessionId, ask };
    }

    it('parks parallel requests side by side, flags the session, and resolves each with its answer', async () => {
      const { sessionId, ask } = await parkingSession();
      const first = ask('t1', 'git push --force');
      const second = ask('t2', 'rm -rf build');

      expect(getLiveSessionState(sessionId).permissionRequests.map((r) => r.toolUseId)).toEqual([
        't1',
        't2',
      ]);
      expect(mockSseEvents.emitPermissionRequests).toHaveBeenLastCalledWith(
        sessionId,
        expect.arrayContaining([expect.objectContaining({ toolUseId: 't2', toolName: 'Bash' })])
      );
      await waitFor(async () =>
        (
          (await testPrisma.session.findUniqueOrThrow({ where: { id: sessionId } }))
            .attentionSummary ?? ''
        ).startsWith('Permission needed')
      );

      expect(
        await respondToPermissionRequest(sessionId, 't2', { allow: false, feedback: 'no' })
      ).toBe(true);
      expect(await second).toEqual({ behavior: 'deny', message: 'no' });
      expect(await respondToPermissionRequest(sessionId, 't1', { allow: true })).toBe(true);
      expect(await first).toEqual({
        behavior: 'allow',
        updatedInput: { command: 'git push --force' },
      });

      expect(getLiveSessionState(sessionId).permissionRequests).toEqual([]);
      expect(mockSseEvents.emitPermissionRequests).toHaveBeenLastCalledWith(sessionId, []);
      // Already answered: nothing left to resolve.
      expect(await respondToPermissionRequest(sessionId, 't1', { allow: true })).toBe(false);
      stopSession(sessionId);
    });

    it('drops a request the CLI aborts, and rejects whatever is parked when the query goes', async () => {
      const { sessionId, ask } = await parkingSession();
      const controller = new AbortController();
      const aborted = ask('t1', 'sleep 100', controller.signal);
      const orphaned = ask('t2', 'make deploy');

      controller.abort();
      await expect(aborted).rejects.toThrow();
      expect(getLiveSessionState(sessionId).permissionRequests.map((r) => r.toolUseId)).toEqual([
        't2',
      ]);
      expect(await respondToPermissionRequest(sessionId, 't1', { allow: true })).toBe(false);

      stopSession(sessionId);
      await expect(orphaned).rejects.toThrow();
      expect(getLiveSessionState(sessionId).permissionRequests).toEqual([]);
    });

    it('keeps track of a permission mode it applied even when a later live setter fails', async () => {
      const { fake, sessionId } = await parkingSession();
      const mcpServers = [{ name: 'x', type: 'http' as const, url: 'http://x' }];
      fake.setMcpServers.mockRejectedValueOnce(new Error('connect failed'));
      mockLoadSettings.mockResolvedValue({
        ...baseSettings,
        mcpServers,
        permissionMode: 'bypassPermissions',
      });
      await refreshSessionSettings(sessionId);
      expect(fake.setPermissionMode).toHaveBeenLastCalledWith('bypassPermissions');

      mockLoadSettings.mockResolvedValue({ ...baseSettings, mcpServers, permissionMode: 'auto' });
      await refreshSessionSettings(sessionId);
      expect(fake.setPermissionMode).toHaveBeenLastCalledWith('auto');
      stopSession(sessionId);
    });

    it('applies a permission mode change live', async () => {
      const { fake, sessionId } = await parkingSession();
      mockLoadSettings.mockResolvedValue({ ...baseSettings, permissionMode: 'bypassPermissions' });
      await refreshSessionSettings(sessionId);
      expect(fake.setPermissionMode).toHaveBeenCalledWith('bypassPermissions');
      stopSession(sessionId);
    });
  });

  describe('notify_user', () => {
    const attentionOf = async (sessionId: string) =>
      (await testPrisma.session.findUniqueOrThrow({ where: { id: sessionId } })).attentionSummary;

    /** A live session whose main agent is mid-turn, between tool calls. */
    async function midTurnSession() {
      const fake = makeFakeQuery();
      _setQueryFactory(fake.factory);
      const sessionId = await createRunningSession();
      await sendUserMessage(sessionId, 'fix it');
      await fake.deliver();
      fake.emit(messageStart());
      fake.emit(messageDelta('tool_use'));
      fake.emit(assistant('calling a tool'));
      await waitFor(async () => (await messagesFor(sessionId)).length >= 2);
      return { fake, sessionId };
    }

    it('holds a mid-turn notification until the turn ends', async () => {
      const { fake, sessionId } = await midTurnSession();

      expect(await notifyUser(sessionId, 'PR ready')).toEqual({ held: true });
      fake.emit(messageStart());
      fake.emit(textBlockStart());
      fake.emit(textDelta('Here is the PR'));
      await waitFor(() => getLiveSessionState(sessionId).partials.length > 0);
      expect(await attentionOf(sessionId)).toBeNull();
      expect(mockSseEvents.emitAttention).not.toHaveBeenCalled();

      fake.emit(messageDelta('end_turn'));
      await waitFor(async () => (await attentionOf(sessionId)) === 'PR ready');
      expect(mockSseEvents.emitAttention).toHaveBeenCalledTimes(1);

      stopSession(sessionId);
    });

    it('notifies when the query dies on its own before the turn ends', async () => {
      const { fake, sessionId } = await midTurnSession();

      await notifyUser(sessionId, 'PR ready');
      fake.end();

      await waitFor(async () => (await attentionOf(sessionId)) === 'PR ready');
    });

    it('drops the notification when the user stops the session', async () => {
      const { sessionId } = await midTurnSession();

      await notifyUser(sessionId, 'PR ready');
      await stopSession(sessionId);

      expect(await attentionOf(sessionId)).toBeNull();
      expect(mockSseEvents.emitAttention).not.toHaveBeenCalled();
    });

    it('drops the notification when the user interrupts the turn', async () => {
      const { fake, sessionId } = await midTurnSession();

      await notifyUser(sessionId, 'PR ready');
      await interruptClaude(sessionId);
      fake.emit(result('error_during_execution'));
      await waitFor(() => !isClaudeRunning(sessionId));

      expect(await attentionOf(sessionId)).toBeNull();
      expect(mockSseEvents.emitAttention).not.toHaveBeenCalled();

      stopSession(sessionId);
    });

    it('notifies right away when the main agent is not generating', async () => {
      const { fake, sessionId } = await midTurnSession();
      fake.emit(messageStart());
      fake.emit(messageDelta('end_turn'));
      fake.emit(result());
      await waitFor(() => !isClaudeRunning(sessionId));

      expect(await notifyUser(sessionId, 'Subagent finished')).toEqual({ held: false });

      expect(await attentionOf(sessionId)).toBe('Subagent finished');
      stopSession(sessionId);
    });
  });

  describe('branch and PR detection at turn end', () => {
    const pr = {
      number: 5,
      title: 'Feat A',
      state: 'open' as const,
      draft: false,
      url: 'https://github.com/o/r/pull/5',
      author: 'me',
      updatedAt: '2024-01-01T00:00:00Z',
      headBranch: 'feat-a',
      headSha: 'abc',
      stackedOn: null,
    };
    const storedInfo = JSON.stringify({ ...pr, checks: null });

    afterEach(async () => {
      const { getCurrentBranch } = await import('./worktree-manager');
      const { fetchPullRequestForBranch } = await import('./github');
      vi.mocked(getCurrentBranch).mockResolvedValue(null);
      vi.mocked(fetchPullRequestForBranch).mockResolvedValue(undefined);
    });

    async function runOneTurn(sessionId: string) {
      const fake = makeFakeQuery();
      _setQueryFactory(fake.factory);
      await sendUserMessage(sessionId, 'go');
      await fake.deliver();
      fake.emit(result());
      await waitFor(() => !isClaudeRunning(sessionId));
      return fake;
    }

    it('persists the PR for the current branch and announces it as a session update', async () => {
      const { getCurrentBranch } = await import('./worktree-manager');
      const { fetchPullRequestForBranch } = await import('./github');
      vi.mocked(getCurrentBranch).mockResolvedValue('feat-a');
      vi.mocked(fetchPullRequestForBranch).mockResolvedValue(pr);
      const { id } = await testPrisma.session.create({
        data: {
          name: 'T',
          status: 'running',
          repoFullName: 'o/r',
        },
      });

      await runOneTurn(id);

      await waitFor(
        async () => (await testPrisma.session.findUnique({ where: { id } }))?.pullRequest !== null
      );
      const row = await testPrisma.session.findUnique({ where: { id } });
      expect(row?.currentBranch).toBe('feat-a');
      expect(row!.pullRequest).toBe(storedInfo);
      expect(fetchPullRequestForBranch).toHaveBeenCalledWith('o/r', 'feat-a');
      expect(mockSseEvents.emitSessionUpdate).toHaveBeenCalledWith(
        id,
        expect.objectContaining({ currentBranch: 'feat-a' })
      );
      stopSession(id);
    });

    it('drops the old PR snapshot when the branch changes and the lookup is unavailable', async () => {
      const { getCurrentBranch } = await import('./worktree-manager');
      const { fetchPullRequestForBranch } = await import('./github');
      vi.mocked(getCurrentBranch).mockResolvedValue('feat-b');
      vi.mocked(fetchPullRequestForBranch).mockResolvedValue(undefined);
      const { id } = await testPrisma.session.create({
        data: {
          name: 'T',
          status: 'running',
          repoFullName: 'o/r',
          currentBranch: 'feat-a',
          pullRequest: storedInfo,
          linkedPullRequest: {
            create: { repoFullName: 'o/r', number: 5, info: storedInfo, fetchedAt: new Date() },
          },
        },
      });

      await runOneTurn(id);

      await waitFor(
        async () =>
          (await testPrisma.session.findUnique({ where: { id } }))?.currentBranch === 'feat-b'
      );
      const row = await testPrisma.session.findUnique({ where: { id } });
      expect(row?.pullRequest).toBeNull();
      stopSession(id);
    });

    it('announces nothing when neither branch nor PR changed', async () => {
      const { getCurrentBranch } = await import('./worktree-manager');
      const { fetchPullRequestForBranch } = await import('./github');
      vi.mocked(getCurrentBranch).mockResolvedValue('feat-a');
      vi.mocked(fetchPullRequestForBranch).mockResolvedValue(pr);
      const { id } = await testPrisma.session.create({
        data: {
          name: 'T',
          status: 'running',
          repoFullName: 'o/r',
          currentBranch: 'feat-a',
          pullRequest: storedInfo,
          linkedPullRequest: {
            create: { repoFullName: 'o/r', number: 5, info: storedInfo, fetchedAt: new Date(0) },
          },
          // Already named, so establishment announces nothing either.
          agentName: 'named-1234',
        },
      });

      await runOneTurn(id);
      await waitFor(() => vi.mocked(fetchPullRequestForBranch).mock.calls.length > 0);
      // Give the fire-and-forget detection a moment to (not) write.
      await new Promise((r) => setTimeout(r, 50));

      const row = await testPrisma.session.findUnique({ where: { id } });
      expect(row?.currentBranch).toBe('feat-a');
      expect(row!.pullRequest).toBe(storedInfo);
      // The check still counts against the staleness TTL...
      expect(row?.prCheckedAt).not.toBeNull();
      // ...but no session event means no needless list refetch on every turn end.
      expect(mockSseEvents.emitSessionUpdate).not.toHaveBeenCalled();
      stopSession(id);
    });
  });

  it('stops the session cgroup scope on stopSession', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();
    await sendUserMessage(sessionId, 'hello');
    await waitFor(() => fake.inputs.length > 0); // query established → scope set

    stopSession(sessionId);

    expect(mockStopSessionScope).toHaveBeenCalledWith(sessionScopeUnitName(sessionId, 'testnonce'));
  });

  it('stopSession resolves only once the session cgroup scope is stopped', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();
    await sendUserMessage(sessionId, 'hello');
    await waitFor(() => fake.inputs.length > 0);

    let releaseScope!: () => void;
    mockStopSessionScope.mockReturnValueOnce(new Promise<void>((r) => (releaseScope = r)));
    let resolved = false;
    const stopping = stopSession(sessionId).then(() => {
      resolved = true;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);
    releaseScope();
    await stopping;
    expect(resolved).toBe(true);
  });

  it('stops the session cgroup scope when the query loop exits on its own', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();
    await sendUserMessage(sessionId, 'hello');
    await waitFor(() => fake.inputs.length > 0);

    fake.end(); // stream ends → runSessionLoop finally, no stopSession involved

    const expected = sessionScopeUnitName(sessionId, 'testnonce');
    await waitFor(() => mockStopSessionScope.mock.calls.some((c) => c[0] === expected));
    expect(mockStopSessionScope).toHaveBeenCalledWith(expected);
  });

  it('records the scope unit on the DB row while live and clears it on stop', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();
    await sendUserMessage(sessionId, 'hello');
    await waitFor(() => fake.inputs.length > 0); // query established → scope recorded

    const expected = sessionScopeUnitName(sessionId, 'testnonce');
    await waitFor(
      async () =>
        (await testPrisma.session.findUnique({ where: { id: sessionId } }))?.sessionScope ===
        expected
    );

    stopSession(sessionId);

    // Cleared so the next startup reap doesn't stop an already-torn-down scope.
    await waitFor(
      async () =>
        (await testPrisma.session.findUnique({ where: { id: sessionId } }))?.sessionScope === null
    );
  });

  it('reapOrphanedSessionScopes stops exactly the recorded scopes and clears them', async () => {
    // Two sessions, only one carrying an orphaned scope (as a crash would leave).
    const orphaned = await testPrisma.session.create({
      data: {
        name: 'Orphan',
        status: 'running',
        sessionScope: 'clawed-session-orphan-abc123.scope',
      },
    });
    const clean = await createRunningSession(); // sessionScope null

    await reapOrphanedSessionScopes();

    // Only the recorded scope is reaped — no glob, so the clean session is untouched.
    expect(mockStopSessionScope.mock.calls).toEqual([['clawed-session-orphan-abc123.scope']]);

    // The recorded name is cleared so a clean next boot reaps nothing.
    expect(
      (await testPrisma.session.findUnique({ where: { id: orphaned.id } }))?.sessionScope
    ).toBe(null);
    expect((await testPrisma.session.findUnique({ where: { id: clean } }))?.sessionScope).toBe(
      null
    );
  });

  it('reapOrphanedSessionScopes is a no-op when no scopes are recorded', async () => {
    await createRunningSession();
    await reapOrphanedSessionScopes();
    expect(mockStopSessionScope).not.toHaveBeenCalled();
  });

  it('streams main-agent partials through an interleaved subagent message', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();
    await sendUserMessage(sessionId, 'hello');

    fake.emit(messageStart());
    fake.emit(textBlockStart());
    fake.emit(textDelta('main '));
    fake.emit(messageStart('task-1'));
    fake.emit(textBlockStart('task-1'));
    fake.emit(textDelta('sub', 'task-1'));
    fake.emit(assistant('sub', 'task-1'));
    fake.emit(textDelta('agent'));

    const latestPartialContent = (parent: string | null) =>
      mockSseEvents.emitNewMessage.mock.calls
        .map(([, m]) => m as { id: string; content: PartialAssistantMessage })
        .filter((m) => m.id === partialMessageId(parent))
        .at(-1)?.content.message.content;
    const mainText = [{ type: 'text', text: 'main agent' }];
    await waitFor(() => isDeepStrictEqual(latestPartialContent(null), mainText));
    expect(latestPartialContent('task-1')).toEqual([{ type: 'text', text: 'sub' }]);

    stopSession(sessionId);
  });

  it('holds each in-progress message’s latest partial until it completes', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();
    await sendUserMessage(sessionId, 'hello');
    const activeText = () =>
      getLiveSessionState(sessionId).partials.map((m) => [
        m.id,
        (m.content as PartialAssistantMessage).message.content,
      ]);

    fake.emit(messageStart());
    fake.emit(textBlockStart());
    fake.emit(textDelta('main'));
    fake.emit(messageStart('task-1'));
    fake.emit(textBlockStart('task-1'));
    fake.emit(textDelta('sub', 'task-1'));
    await waitFor(() => getLiveSessionState(sessionId).partials.length === 2);
    expect(activeText()).toEqual([
      [partialMessageId(null), [{ type: 'text', text: 'main' }]],
      [partialMessageId('task-1'), [{ type: 'text', text: 'sub' }]],
    ]);

    // A complete message supersedes its own stream's partial…
    fake.emit(assistant('sub', 'task-1'));
    await waitFor(() => getLiveSessionState(sessionId).partials.length === 1);
    expect(activeText()).toEqual([[partialMessageId(null), [{ type: 'text', text: 'main' }]]]);

    // …and the turn's result all of them.
    fake.emit(result());
    await waitFor(() => getLiveSessionState(sessionId).partials.length === 0);

    stopSession(sessionId);
  });

  it('bumps lastActivityAt on user sends but not on assistant traffic', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();
    const past = new Date('2020-01-01T00:00:00Z');
    await testPrisma.session.update({
      where: { id: sessionId },
      data: { lastActivityAt: past },
    });

    // Sending a prompt is a user interaction — it bumps (awaited before return).
    await sendUserMessage(sessionId, 'hello');
    const afterSend = await testPrisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(afterSend.lastActivityAt.getTime()).toBeGreaterThan(past.getTime());

    // Assistant/result persistence must NOT bump, so sessions working in the
    // background don't reorder the list. Pin a sentinel and let the turn finish.
    const sentinel = new Date('2021-01-01T00:00:00Z');
    await testPrisma.session.update({
      where: { id: sessionId },
      data: { lastActivityAt: sentinel },
    });
    fake.emit(assistant('hi there'));
    fake.emit(result());
    await waitFor(async () => (await messagesFor(sessionId)).length >= 3);

    const afterTurn = await testPrisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(afterTurn.lastActivityAt.getTime()).toBe(sentinel.getTime());

    stopSession(sessionId);
  });

  it('keeps the query alive across turns and survives a background task past turn end', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    // Turn 1
    await sendUserMessage(sessionId, 'start a background job');
    await fake.deliver();
    fake.emit(assistant('starting'));
    fake.emit(backgroundTasksChanged('task-1'));
    fake.emit(taskStarted('task-1'));
    fake.emit(result()); // main turn ends, but the query stays alive

    await waitFor(() => !isClaudeRunning(sessionId));
    // turnActive is false, but the background task is still tracked.
    expect(getLiveSessionState(sessionId).backgroundTasks.map((t) => t.taskId)).toEqual(['task-1']);
    expect(mockSseEvents.emitBackgroundTasks).toHaveBeenCalledWith(sessionId, [
      expect.objectContaining({ taskId: 'task-1', description: 'background work' }),
    ]);

    // The background task settles later, and the agent autonomously continues.
    fake.emit(backgroundTasksChanged());
    fake.emit(taskNotification('task-1'));
    fake.emit(assistant('background job done'));
    fake.emit(result());

    await waitFor(() => getLiveSessionState(sessionId).backgroundTasks.length === 0);
    await waitFor(async () => {
      const types = (await messagesFor(sessionId)).map((m) => m.type);
      // user, assistant, task_started(system), result, task_notification(system), assistant, result
      return types.filter((t) => t === 'assistant').length === 2;
    });

    const msgs = await messagesFor(sessionId);
    // sequences are contiguous and ordered across both turns + background messages.
    expect(msgs.map((m) => m.sequence)).toEqual([...Array(msgs.length).keys()]);

    stopSession(sessionId);
  });

  it('stopBackgroundTask asks the SDK to stop; the next level signal clears the task', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'start a background job');
    fake.emit(backgroundTasksChanged('task-1'));
    fake.emit(result());
    await waitFor(() => getLiveSessionState(sessionId).backgroundTasks.length === 1);

    expect(await stopBackgroundTask(sessionId, 'task-1')).toBe(true);
    expect(fake.stopTask).toHaveBeenCalledWith('task-1');

    mockSseEvents.emitBackgroundTasks.mockClear();
    fake.emit(backgroundTasksChanged());
    await waitFor(() => getLiveSessionState(sessionId).backgroundTasks.length === 0);
    expect(mockSseEvents.emitBackgroundTasks).toHaveBeenCalledWith(sessionId, []);

    stopSession(sessionId);
  });

  it('stopBackgroundTask returns false when the SDK rejects or there is no live query', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'hi');
    await waitFor(() => fake.inputs.length > 0);

    fake.stopTask.mockRejectedValueOnce(new Error('no such task'));
    expect(await stopBackgroundTask(sessionId, 'ghost')).toBe(false);
    expect(await stopBackgroundTask('00000000-0000-0000-0000-000000000000', 'task-1')).toBe(false);

    stopSession(sessionId);
  });

  it('resets the background-task set when the CLI process exits', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'start a background job');
    fake.emit(backgroundTasksChanged('task-1'));
    await waitFor(() => getLiveSessionState(sessionId).backgroundTasks.length === 1);

    // The level is per-process and a new CLI sends nothing at startup, so a stale
    // set must not survive into the next process.
    fake.end();
    await waitFor(() => getLiveSessionState(sessionId).backgroundTasks.length === 0);
    expect(mockSseEvents.emitBackgroundTasks).toHaveBeenLastCalledWith(sessionId, []);

    stopSession(sessionId);
  });

  it('revives the conversation the CLI switched to on /clear, not the original', async () => {
    const resumes: (string | undefined)[] = [];
    let fake = makeFakeQuery();
    _setQueryFactory((p) => {
      resumes.push((p.options as { resume?: string }).resume);
      return fake.factory(p);
    });
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, '/clear');
    fake.emit(systemInit(sessionId));
    // The real CLI announces a reset first, under an id with no transcript.
    fake.emit({
      type: 'conversation_reset',
      new_conversation_id: 'decoy',
      session_id: sessionId,
      uuid: nextUuid(),
    } as unknown as SDKMessage);
    fake.emit(systemInit('post-clear'));
    fake.emit(result());
    await waitFor(
      async () =>
        (await testPrisma.session.findUnique({ where: { id: sessionId } }))?.claudeSessionId ===
        'post-clear'
    );
    stopSession(sessionId);

    fake = makeFakeQuery();
    await sendUserMessage(sessionId, 'hello again');
    // First establish had no conversation, so it started fresh; the revive resumes /clear's.
    expect(resumes).toEqual([undefined, 'post-clear']);
    stopSession(sessionId);
  });

  it('resumes under the session id when the CLI never switched conversations', async () => {
    const resumes: (string | undefined)[] = [];
    let fake = makeFakeQuery();
    _setQueryFactory((p) => {
      resumes.push((p.options as { resume?: string }).resume);
      return fake.factory(p);
    });
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'hi');
    await fake.deliver();
    fake.emit(systemInit(sessionId));
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));
    stopSession(sessionId);

    fake = makeFakeQuery();
    await sendUserMessage(sessionId, 'hello again');
    expect(resumes).toEqual([undefined, sessionId]);
    stopSession(sessionId);
  });

  it('starts fresh when messages exist but the CLI never started a conversation', async () => {
    const resumes: (string | undefined)[] = [];
    let fake = makeFakeQuery();
    _setQueryFactory((p) => {
      resumes.push((p.options as { resume?: string }).resume);
      return fake.factory(p);
    });
    const sessionId = await createRunningSession();

    // The query dies before any system/init; only the app-side user bubble is saved.
    await sendUserMessage(sessionId, 'hi');
    fake.end();
    await waitFor(() => !isClaudeRunning(sessionId));
    stopSession(sessionId);
    expect(await testPrisma.message.count({ where: { sessionId } })).toBeGreaterThan(0);

    fake = makeFakeQuery();
    await sendUserMessage(sessionId, 'hello again');
    expect(resumes).toEqual([undefined, undefined]);
    stopSession(sessionId);
  });

  it('passes MCP servers via a --mcp-config file, not inline on argv', async () => {
    const fake = makeFakeQuery();
    let options:
      { extraArgs?: Record<string, string>; mcpServers?: Record<string, unknown> } | undefined;
    _setQueryFactory((p) => {
      options = p.options as {
        extraArgs?: Record<string, string>;
        mcpServers?: Record<string, unknown>;
      };
      return fake.factory(p);
    });
    mockLoadSettings.mockResolvedValue({
      ...baseSettings,
      mcpServers: [
        {
          name: 'secret',
          type: 'http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer super-secret-token' },
        },
      ],
    });
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'hello');
    await fake.deliver();
    // Secrets go to a file path, never onto argv via options.mcpServers.
    expect(mockWriteSessionMcpConfig).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({
        secret: expect.objectContaining({
          headers: { Authorization: 'Bearer super-secret-token' },
        }),
      })
    );
    expect(options?.extraArgs?.['mcp-config']).toBe(`/tmp/worktrees/${sessionId}/mcp-config.json`);
    expect(options?.mcpServers).toBeUndefined();

    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));
    stopSession(sessionId);
  });

  it('keeps the built-in MCP server connected through a live MCP settings change', async () => {
    const fake = makeFakeQuery();
    let builtin: unknown;
    _setQueryFactory((p) => {
      builtin = (p.options as { mcpServers?: Record<string, unknown> }).mcpServers?.[
        'clawed-abode'
      ];
      return fake.factory(p);
    });
    mockLoadSettings.mockResolvedValue({ ...baseSettings, builtinTools: 'basic' });
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'hello');
    await fake.deliver();
    expect(builtin).toMatchObject({ type: 'sdk' });
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));

    const added = { name: 'added', type: 'stdio' as const, command: 'node' };
    mockLoadSettings.mockResolvedValue({
      ...baseSettings,
      builtinTools: 'basic',
      mcpServers: [added],
    });
    await sendUserMessage(sessionId, 'again');
    expect(fake.setMcpServers).toHaveBeenCalledWith({
      added: { command: 'node' },
      'clawed-abode': builtin,
    });
    stopSession(sessionId);
  });

  describe('MCP tool filtering', () => {
    const todo = (
      toolFilter: { allowed: string[]; hidden: string[] } | undefined,
      command = 'node'
    ) => ({
      name: 'todo',
      type: 'stdio' as const,
      command,
      ...(toolFilter && { toolFilter }),
    });
    type PreToolUse = (toolName: string) => Promise<unknown>;

    /** Start a session on `server` and return a caller for its PreToolUse hook. */
    async function startFiltered(
      fake: ReturnType<typeof makeFakeQuery>,
      server: ReturnType<typeof todo>
    ) {
      let options: Options | undefined;
      _setQueryFactory((p) => {
        options = p.options as Options;
        return fake.factory(p);
      });
      mockLoadSettings.mockResolvedValue({ ...baseSettings, mcpServers: [server] });
      const sessionId = await createRunningSession();
      await sendUserMessage(sessionId, 'hello');
      await fake.deliver();
      fake.emit(result());
      await waitFor(() => !isClaudeRunning(sessionId));
      const [hook] = options!.hooks!.PreToolUse![0].hooks;
      const preToolUse: PreToolUse = (tool_name) =>
        hook(
          {
            hook_event_name: 'PreToolUse',
            tool_name,
            tool_input: {},
            tool_use_id: 't1',
            session_id: sessionId,
            transcript_path: '',
            cwd: '/w',
          },
          't1',
          { signal: new AbortController().signal }
        );
      return { sessionId, preToolUse };
    }

    const denied = { hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) };

    it('hides the filtered tools before the first prompt and refuses calls outside the allowlist', async () => {
      const fake = makeFakeQuery();
      const { sessionId, preToolUse } = await startFiltered(
        fake,
        todo({ allowed: ['list'], hidden: ['delete'] })
      );

      expect(fake.applyFlagSettings).toHaveBeenCalledWith(
        expect.objectContaining({ permissions: { deny: ['mcp__todo__delete'] } })
      );
      expect(fake.flagSettingsAt).toEqual([0]);
      expect(await preToolUse('mcp__todo__list')).toEqual({});
      expect(await preToolUse('mcp__todo__delete')).toMatchObject(denied);
      expect(await preToolUse('mcp__todo__added-later')).toMatchObject(denied);
      stopSession(sessionId);
    });

    it('applies a filter change live without reconnecting the server', async () => {
      const fake = makeFakeQuery();
      const { sessionId, preToolUse } = await startFiltered(
        fake,
        todo({ allowed: ['list'], hidden: ['delete'] })
      );

      mockLoadSettings.mockResolvedValue({
        ...baseSettings,
        mcpServers: [todo({ allowed: ['list', 'delete'], hidden: [] })],
      });
      await sendUserMessage(sessionId, 'again');

      expect(fake.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { deny: [] } });
      expect(fake.setMcpServers).not.toHaveBeenCalled();
      expect(await preToolUse('mcp__todo__delete')).toEqual({});
      stopSession(sessionId);
    });

    it('retries hiding the filtered tools after the first attempt fails', async () => {
      const fake = makeFakeQuery();
      fake.applyFlagSettings.mockRejectedValueOnce(new Error('not yet'));
      const filtered = todo({ allowed: ['list'], hidden: ['delete'] });
      const { sessionId } = await startFiltered(fake, filtered);

      await sendUserMessage(sessionId, 'again');

      expect(fake.applyFlagSettings).toHaveBeenCalledTimes(2);
      expect(fake.applyFlagSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ permissions: { deny: ['mcp__todo__delete'] } })
      );
      stopSession(sessionId);
    });

    it('enforces a newly saved filter without waiting for the next send', async () => {
      const fake = makeFakeQuery();
      const { sessionId, preToolUse } = await startFiltered(fake, todo(undefined));

      mockLoadSettings.mockResolvedValue({
        ...baseSettings,
        mcpServers: [todo({ allowed: ['list'], hidden: ['delete'] })],
      });
      await refreshAllSessionSettings();

      expect(await preToolUse('mcp__todo__delete')).toMatchObject(denied);
      expect(fake.applyFlagSettings).toHaveBeenLastCalledWith({
        permissions: { deny: ['mcp__todo__delete'] },
      });
      stopSession(sessionId);
    });

    it('never lets a stale settings load land after a newer one', async () => {
      const fake = makeFakeQuery();
      const { sessionId, preToolUse } = await startFiltered(fake, todo(undefined));

      let releaseStale: (() => void) | undefined;
      const unfiltered = { ...baseSettings, mcpServers: [todo(undefined)] };
      mockLoadSettings.mockImplementationOnce(
        () => new Promise((resolve) => (releaseStale = () => resolve(unfiltered)))
      );
      mockLoadSettings.mockResolvedValue({
        ...baseSettings,
        mcpServers: [todo({ allowed: ['list'], hidden: ['delete'] })],
      });
      const stale = refreshSessionSettings(sessionId);
      const fresh = refreshSessionSettings(sessionId);
      await waitFor(() => releaseStale !== undefined);
      releaseStale!();
      await Promise.all([stale, fresh]);

      expect(await preToolUse('mcp__todo__delete')).toMatchObject(denied);
      stopSession(sessionId);
    });

    it('enforces a tightened filter even when the live apply fails', async () => {
      const fake = makeFakeQuery();
      const { sessionId, preToolUse } = await startFiltered(fake, todo(undefined));
      expect(fake.applyFlagSettings).not.toHaveBeenCalledWith(
        expect.objectContaining({ permissions: expect.anything() })
      );

      fake.setMcpServers.mockRejectedValueOnce(new Error('reconnect failed'));
      mockLoadSettings.mockResolvedValue({
        ...baseSettings,
        mcpServers: [todo({ allowed: ['list'], hidden: ['delete'] }, 'node2')],
      });
      await sendUserMessage(sessionId, 'again');

      expect(await preToolUse('mcp__todo__delete')).toMatchObject(denied);
      expect(await preToolUse('mcp__todo__list')).toEqual({});
      stopSession(sessionId);
    });
  });

  it('passes the resolved settingSources through to the SDK query', async () => {
    const fake = makeFakeQuery();
    let options: { settingSources?: string[] } | undefined;
    _setQueryFactory((p) => {
      options = p.options as { settingSources?: string[] };
      return fake.factory(p);
    });
    mockLoadSettings.mockResolvedValue({
      ...baseSettings,
      settingSources: ['user', 'project'],
    });
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'hello');
    await fake.deliver();
    expect(options?.settingSources).toEqual(['user', 'project']);

    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));
    stopSession(sessionId);
  });

  describe('agent environment', () => {
    beforeEach(() => {
      vi.stubEnv('PASSWORD_HASH', 'server-only-password-hash');
      vi.stubEnv('ENCRYPTION_KEY', 'server-only-encryption-key-0123456789abcdef');
      resetEnvCache();
      resetBaseEnvCache();
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      resetEnvCache();
      resetBaseEnvCache();
    });

    it('passes user env vars and the Claude API key to the SDK query, but not server secrets', async () => {
      const fake = makeFakeQuery();
      let agentEnv: Record<string, string | undefined> | undefined;
      _setQueryFactory((p) => {
        agentEnv = (p.options as { env?: Record<string, string | undefined> }).env;
        return fake.factory(p);
      });
      mockLoadSettings.mockResolvedValue({
        ...baseSettings,
        envVars: [{ name: 'MY_TOOL_TOKEN', value: 'user-configured-value' }],
        claudeApiKey: 'sk-ant-oat-test-key',
      });
      const sessionId = await createRunningSession();

      await sendUserMessage(sessionId, 'hello');
      await fake.deliver();
      expect(agentEnv).toMatchObject({
        MY_TOOL_TOKEN: 'user-configured-value',
        CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-test-key',
      });
      expect(agentEnv?.PATH).toBeDefined();
      expect(agentEnv).not.toHaveProperty('PASSWORD_HASH');
      expect(agentEnv).not.toHaveProperty('ENCRYPTION_KEY');

      fake.emit(result());
      await waitFor(() => !isClaudeRunning(sessionId));
      stopSession(sessionId);
    });
  });

  it('pushes a message sent mid-turn straight to the SDK, stamped for delivery tracking', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'first');
    fake.emit(messageStart());
    await waitFor(() => isClaudeRunning(sessionId));

    // A send while the turn is active is NOT held back — it goes to the SDK
    // immediately as its own message, so the CLI can fold it into the running
    // turn at the next tool-result boundary.
    await sendUserMessage(sessionId, 'second');
    await waitFor(() => fake.inputs.length >= 2);
    expect(fake.inputs.map((m) => m.message.content)).toEqual(['first', 'second']);
    // Each carries a uuid so the CLI reports its delivery over command_lifecycle.
    expect(fake.inputs.every((m) => typeof m.uuid === 'string' && m.uuid.length > 0)).toBe(true);
    expect(new Set(fake.inputs.map((m) => m.uuid)).size).toBe(2);

    // Both are persisted as their own bubbles right away — nothing waits for a flush.
    const userMsgs = (await messagesFor(sessionId)).filter((m) => m.type === 'user');
    expect(userMsgs).toHaveLength(2);

    stopSession(sessionId);
  });

  describe('reviving without a prompt', () => {
    let workspace: string;
    beforeEach(async () => {
      workspace = await mkdtemp(join(tmpdir(), 'revive-'));
      const { getSessionWorkingDir } = await import('./worktree-manager');
      vi.mocked(getSessionWorkingDir).mockReturnValue(workspace);
    });
    afterEach(async () => {
      await rm(workspace, { recursive: true, force: true });
      const { getSessionWorkingDir } = await import('./worktree-manager');
      vi.mocked(getSessionWorkingDir).mockReturnValue('/tmp/spike-runner-test');
    });

    describe('when the CLI dies on its own', () => {
      afterEach(() => mockWasKilledByOomd.mockReset().mockResolvedValue(false));

      it('revives a session systemd-oomd killed and tells the agent what it lost', async () => {
        const fake = makeFakeQuery();
        _setQueryFactory(fake.factory);
        const sessionId = await createRunningSession();
        await sendUserMessage(sessionId, 'build everything');
        await fake.deliver();
        fake.emit(messageStart());
        mockWasKilledByOomd.mockResolvedValue(true);

        const revived = makeFakeQuery();
        _setQueryFactory(revived.factory);
        fake.end();

        await waitFor(() => revived.inputs.length >= 1);
        const notice = revived.inputs[0].message.content;
        expect(notice).toMatch(/systemd-oomd killed/);
        expect(notice).toMatch(/turn was cut off/);
        expect(mockWasKilledByOomd).toHaveBeenCalledWith(
          sessionScopeUnitName(sessionId, 'testnonce')
        );
        const row = await testPrisma.session.findUniqueOrThrow({ where: { id: sessionId } });
        expect(row.restartNotice).toBeNull();
        expect(row.attentionSummary).toMatch(/systemd-oomd/);
        stopSession(sessionId);
      });

      it('revives only once per user interaction, leaving a session killed again down', async () => {
        const first = makeFakeQuery();
        _setQueryFactory(first.factory);
        const sessionId = await createRunningSession();
        await sendUserMessage(sessionId, 'build everything');
        await waitFor(() => first.inputs.length > 0);
        mockWasKilledByOomd.mockResolvedValue(true);
        const attentionOf = async () =>
          (await testPrisma.session.findUniqueOrThrow({ where: { id: sessionId } }))
            .attentionSummary;

        const revived = makeFakeQuery();
        _setQueryFactory(revived.factory);
        first.end();
        await waitFor(() => revived.inputs.length >= 1);

        // Killed again with no word from the user: stays down.
        const unused = makeFakeQuery();
        const unusedFactory = vi.fn(unused.factory);
        _setQueryFactory(unusedFactory);
        revived.end();
        await waitFor(async () => /again/.test((await attentionOf()) ?? ''));
        await new Promise((r) => setTimeout(r, 100));
        expect(unusedFactory).not.toHaveBeenCalled();
        expect(
          (await testPrisma.session.findUniqueOrThrow({ where: { id: sessionId } })).restartNotice
        ).toBeNull();

        // The user replies, which earns the agent another automatic revive.
        const afterReply = makeFakeQuery();
        _setQueryFactory(afterReply.factory);
        await sendUserMessage(sessionId, 'try with less parallelism');
        await waitFor(() => afterReply.inputs.length > 0);
        const revivedAgain = makeFakeQuery();
        _setQueryFactory(revivedAgain.factory);
        afterReply.end();
        await waitFor(() => revivedAgain.inputs.length >= 1);
        expect(revivedAgain.inputs[0].message.content).toMatch(/systemd-oomd killed/);
        stopSession(sessionId);
      });

      it('leaves a session that died for another reason down until the next interaction', async () => {
        const fake = makeFakeQuery();
        _setQueryFactory(fake.factory);
        const sessionId = await createRunningSession();
        await sendUserMessage(sessionId, 'hello');
        await waitFor(() => fake.inputs.length > 0);

        const revived = makeFakeQuery();
        const factory = vi.fn(revived.factory);
        _setQueryFactory(factory);
        fake.end();

        await waitFor(() => mockWasKilledByOomd.mock.calls.length > 0);
        await new Promise((r) => setTimeout(r, 50));
        expect(factory).not.toHaveBeenCalled();
        stopSession(sessionId);
      });
    });

    it('applies a permission mode change saved while the query is still being established', async () => {
      const fake = makeFakeQuery();
      _setQueryFactory(fake.factory);
      const sessionId = await createRunningSession();
      let releaseLoad!: () => void;
      const loaded = new Promise<void>((resolve) => (releaseLoad = resolve));
      let loading = false;
      mockLoadSettings.mockImplementationOnce(async () => {
        loading = true;
        await loaded;
        return baseSettings;
      });

      const revived = reviveSession(sessionId);
      await waitFor(() => loading);
      mockLoadSettings.mockResolvedValue({ ...baseSettings, permissionMode: 'bypassPermissions' });
      const refreshed = refreshAllSessionSettings();
      releaseLoad();
      await Promise.all([revived, refreshed]);

      expect(fake.setPermissionMode).toHaveBeenCalledWith('bypassPermissions');
      stopSession(sessionId);
    });

    it('starts every running session without sending a prompt, leaving stopped ones alone', async () => {
      const fake = makeFakeQuery();
      const factory = vi.fn(fake.factory);
      _setQueryFactory(factory);
      const running = await createRunningSession();
      await testPrisma.session.create({
        data: { name: 'Stopped', status: 'stopped' },
      });

      await reviveRunningSessions();

      expect(factory).toHaveBeenCalledTimes(1);
      expect(fake.inputs).toHaveLength(0);
      expect(isClaudeRunning(running)).toBe(false);
      stopSession(running);
    });

    describe('after a graceful shutdown', () => {
      afterEach(() => _resetShutdown());

      const restartNoticeOf = async (id: string) =>
        (await testPrisma.session.findUniqueOrThrow({ where: { id } })).restartNotice;

      it('tells an agent cut off mid-turn, once, when its query is revived', async () => {
        const fake = makeFakeQuery();
        _setQueryFactory(fake.factory);
        const sessionId = await createRunningSession();
        await sendUserMessage(sessionId, 'do the thing');
        await fake.deliver();
        fake.emit(messageStart());
        fake.emit(assistant('working on it'));
        await waitFor(async () => (await messagesFor(sessionId)).length >= 2);
        expect(getLiveSessionState(sessionId).pendingMessageIds).toEqual([]);

        await stopAllSessions();
        _resetShutdown();
        expect(await restartNoticeOf(sessionId)).toMatch(/turn was cut off/);

        const revived = makeFakeQuery();
        _setQueryFactory(revived.factory);
        await reviveSession(sessionId);
        await waitFor(() => revived.inputs.length >= 1);
        expect(revived.inputs[0].message.content).toMatch(/server restarted/);
        expect(await restartNoticeOf(sessionId)).toBeNull();

        stopSession(sessionId);
        const again = makeFakeQuery();
        const factory = vi.fn(again.factory);
        _setQueryFactory(factory);
        await reviveSession(sessionId);
        expect(factory).toHaveBeenCalledTimes(1);
        expect(again.inputs).toHaveLength(0);
        stopSession(sessionId);
      });

      it('starts no CLI once shutdown has begun', async () => {
        const factory = vi.fn(makeFakeQuery().factory);
        _setQueryFactory(factory);
        const sessionId = await createRunningSession();

        await stopAllSessions();
        await expect(sendUserMessage(sessionId, 'hello')).rejects.toThrow();
        expect(factory).not.toHaveBeenCalled();
      });

      it('lists background tasks the shutdown killed', async () => {
        const fake = makeFakeQuery();
        _setQueryFactory(fake.factory);
        const sessionId = await createRunningSession();
        await reviveSession(sessionId);
        fake.emit(backgroundTasksChanged('task-1'));
        await waitFor(() => getLiveSessionState(sessionId).backgroundTasks.length === 1);

        await stopAllSessions();
        expect(await restartNoticeOf(sessionId)).toContain('background work');
      });

      it('records nothing for an idle session', async () => {
        _setQueryFactory(makeFakeQuery().factory);
        const sessionId = await createRunningSession();
        await reviveSession(sessionId);

        await stopAllSessions();
        expect(await restartNoticeOf(sessionId)).toBeNull();
      });
    });

    it('skips a session whose workspace is gone', async () => {
      const fake = makeFakeQuery();
      const factory = vi.fn(fake.factory);
      _setQueryFactory(factory);
      const sessionId = await createRunningSession();
      await rm(workspace, { recursive: true, force: true });

      await reviveSession(sessionId);

      expect(factory).not.toHaveBeenCalled();
    });
  });

  it('drops the echo of a pushed prompt but persists a message from another session', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'hello');
    await waitFor(() => fake.inputs.length >= 1);
    const replay = (fields: Record<string, unknown>) =>
      ({
        type: 'user',
        parent_tool_use_id: null,
        session_id: 's',
        isReplay: true,
        ...fields,
      }) as unknown as SDKMessage;
    fake.emit(replay({ uuid: fake.inputs[0].uuid, message: { role: 'user', content: 'hello' } }));
    fake.emit(
      replay({
        uuid: nextUuid(),
        message: { role: 'user', content: '<cross-session-message>hi</cross-session-message>' },
        origin: { kind: 'peer', from: 'uds:/x.sock', name: 'other-1234', body: 'hi' },
      })
    );
    fake.emit(result());

    await waitFor(async () => (await messagesFor(sessionId)).length >= 3);
    const msgs = await messagesFor(sessionId);
    expect(msgs.map((m) => m.type)).toEqual(['user', 'user', 'result']);
    expect(JSON.parse(msgs[1].content).origin.name).toBe('other-1234');

    stopSession(sessionId);
  });

  it('marks a message pending until the CLI reports it started, and never persists the lifecycle events', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'hello');
    await waitFor(() => fake.inputs.length >= 1);
    const commandUuid = fake.inputs[0].uuid!;

    // Pending from the moment we push: the bubble exists but the agent hasn't read it.
    const [messageId] = getLiveSessionState(sessionId).pendingMessageIds;
    expect(messageId).toBeDefined();
    expect(mockSseEvents.emitPendingMessages).toHaveBeenLastCalledWith(sessionId, [messageId]);
    const [persisted] = (await messagesFor(sessionId)).filter((m) => m.type === 'user');
    expect(persisted.id).toBe(messageId);

    // `queued` is just the CLI acknowledging receipt — still pending.
    fake.emit(commandLifecycle(commandUuid, 'queued'));
    fake.emit(messageStart());
    await waitFor(() => isClaudeRunning(sessionId));
    expect(getLiveSessionState(sessionId).pendingMessageIds).toEqual([messageId]);

    // `started` means the agent is reading it now.
    fake.emit(commandLifecycle(commandUuid, 'started'));
    await waitFor(() => getLiveSessionState(sessionId).pendingMessageIds.length === 0);
    expect(mockSseEvents.emitPendingMessages).toHaveBeenLastCalledWith(sessionId, []);

    fake.emit(commandLifecycle(commandUuid, 'completed'));
    fake.emit(messageDelta('end_turn'));
    await waitFor(() => !isClaudeRunning(sessionId));

    // Lifecycle events are bookkeeping, never transcript content.
    const stored = await messagesFor(sessionId);
    expect(stored.some((m) => JSON.stringify(m.content).includes('command_lifecycle'))).toBe(false);

    stopSession(sessionId);
  });

  it('holds the running indicator across a turn end while a pushed message is still undelivered', async () => {
    // The CLI usually folds a mid-turn message into the running turn, but if the
    // turn ends first it starts a fresh one for it. The result/message_start gap
    // in between must not blip the composer idle.
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'first');
    fake.emit(messageStart());
    await waitFor(() => isClaudeRunning(sessionId));
    await waitFor(() => fake.inputs.length >= 1);
    fake.emit(commandLifecycle(fake.inputs[0].uuid!, 'started'));

    await sendUserMessage(sessionId, 'follow up');
    await waitFor(() => fake.inputs.length >= 2);
    const followUpUuid = fake.inputs[1].uuid!;

    mockSseEvents.emitClaudeRunning.mockClear();

    // Turn 1 ends while the follow-up is still queued in the CLI.
    fake.emit(messageDelta('end_turn'));
    fake.emit(result());
    expect(isClaudeRunning(sessionId)).toBe(true);
    expect(mockSseEvents.emitClaudeRunning).not.toHaveBeenCalledWith(sessionId, false);

    // The follow-up's own turn runs and ends: now the session is genuinely idle.
    fake.emit(commandLifecycle(followUpUuid, 'started'));
    fake.emit(messageStart());
    fake.emit(messageDelta('end_turn'));
    await waitFor(() => !isClaudeRunning(sessionId));

    stopSession(sessionId);
  });

  it('cancels undelivered messages on interrupt, deleting their bubbles and handing the text back', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'first');
    await waitFor(() => fake.inputs.length >= 1);
    fake.emit(commandLifecycle(fake.inputs[0].uuid!, 'started'));
    fake.emit(messageStart());
    await waitFor(() => isClaudeRunning(sessionId));

    await sendUserMessage(sessionId, 'never read');
    await waitFor(() => fake.inputs.length >= 2);
    const [pendingId] = getLiveSessionState(sessionId).pendingMessageIds;

    // Stop means stop: the SDK would otherwise run the still-queued message as
    // its own turn the instant the interrupt lands.
    const { interrupted, cancelled } = await interruptClaude(sessionId);
    expect(interrupted).toBe(true);
    expect(cancelled).toEqual([{ text: 'never read', attachments: [] }]);
    expect(fake.cancelAsyncMessage).toHaveBeenCalledWith(fake.inputs[1].uuid);

    // Its bubble describes something that never happened, so it is deleted.
    expect(getLiveSessionState(sessionId).pendingMessageIds).toEqual([]);
    expect(mockSseEvents.emitMessageRemoved).toHaveBeenCalledWith(sessionId, pendingId);
    const userMsgs = (await messagesFor(sessionId)).filter((m) => m.type === 'user');
    expect(userMsgs.map((m) => m.id)).not.toContain(pendingId);

    fake.emit(result('error_during_execution'));
    await waitFor(() => !isClaudeRunning(sessionId));

    stopSession(sessionId);
  });

  it('clears the pending set when the query tears down', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'in flight');
    await waitFor(() => getLiveSessionState(sessionId).pendingMessageIds.length === 1);

    // A delivery in flight dies with the query; the marker must not hang forever.
    stopSession(sessionId);
    await waitFor(() => getLiveSessionState(sessionId).pendingMessageIds.length === 0);
    expect(mockSseEvents.emitPendingMessages).toHaveBeenLastCalledWith(sessionId, []);
    expect(isClaudeRunning(sessionId)).toBe(false);
  });

  it('undoes the bubble and reports failure when the query dies mid-send', async () => {
    // The insert is awaited, so the query loop can exit inside it. Tracking a
    // command we never managed to push would strand it in flight — nothing retires
    // it, so the composer would read "working" forever.
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    // Establish the query, then kill it while the next send is preparing.
    await sendUserMessage(sessionId, 'first');
    await fake.deliver();
    await waitFor(() => fake.inputs.length >= 1);
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));

    mockResolveUploadPaths.mockImplementationOnce(async (_id: string, names: string[]) => {
      stopSession(sessionId);
      return names;
    });

    await expect(sendUserMessage(sessionId, 'lost', ['aaaa1111-doc.md'])).rejects.toThrow(
      'Session query is not available'
    );

    // No half-written state: no bubble claiming the agent saw it, nothing in flight,
    // and the session is idle rather than pinned "working".
    const userMsgs = (await messagesFor(sessionId)).filter((m) => m.type === 'user');
    expect(userMsgs.map((m) => JSON.parse(m.content as string).content)).toEqual(['first']);
    expect(getLiveSessionState(sessionId).pendingMessageIds).toEqual([]);
    expect(isClaudeRunning(sessionId)).toBe(false);
  });

  it('retires an in-flight command the CLI never reports on, after one turn boundary', async () => {
    // A dropped `command_lifecycle` must not pin the composer "working" forever —
    // but an entry still has to survive the single boundary that the
    // fold-after-turn-end case needs (see the test above).
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'first');
    await waitFor(() => fake.inputs.length >= 1);
    fake.emit(commandLifecycle(fake.inputs[0].uuid!, 'started'));
    fake.emit(messageStart());
    await waitFor(() => isClaudeRunning(sessionId));

    // A second send whose lifecycle report never arrives.
    await sendUserMessage(sessionId, 'never reported');
    await waitFor(() => getLiveSessionState(sessionId).pendingMessageIds.length === 1);

    // One boundary: still held (this is the legitimate cross-turn-gap case).
    fake.emit(messageDelta('end_turn'));
    fake.emit(result());
    expect(isClaudeRunning(sessionId)).toBe(true);

    // A second boundary means it is never coming — release rather than strand.
    fake.emit(messageStart());
    fake.emit(messageDelta('end_turn'));
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));
    expect(getLiveSessionState(sessionId).pendingMessageIds).toEqual([]);

    stopSession(sessionId);
  });

  it('reports interrupted:false when Stop only recalled a message (no turn to abort)', async () => {
    // The caller stamps "Interrupted" on the last message when this is true — doing
    // that for a turn that had already completed would corrupt the transcript.
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'first');
    await waitFor(() => fake.inputs.length >= 1);
    fake.emit(commandLifecycle(fake.inputs[0].uuid!, 'started'));
    fake.emit(messageStart());
    await waitFor(() => isClaudeRunning(sessionId));
    await sendUserMessage(sessionId, 'not read yet');
    await waitFor(() => fake.inputs.length >= 2);

    // The turn ends; only the un-picked-up message keeps the session "running".
    fake.emit(messageDelta('end_turn'));
    fake.emit(result());
    await waitFor(async () => (await messagesFor(sessionId)).some((m) => m.type === 'result'));
    expect(isClaudeRunning(sessionId)).toBe(true);

    const { interrupted, cancelled } = await interruptClaude(sessionId);
    expect(interrupted).toBe(false);
    expect(cancelled).toEqual([{ text: 'not read yet', attachments: [] }]);
    await waitFor(() => !isClaudeRunning(sessionId));

    stopSession(sessionId);
  });

  it("treats Stop on an idle session's unread send as a recall, not an interrupt", async () => {
    // The push set turnActive optimistically; recalling it means no turn ever ran,
    // so there is nothing to stamp "Interrupted" and no turn-end to claim.
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'first');
    await fake.deliver();
    fake.emit(messageStart());
    fake.emit(messageDelta('end_turn'));
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));

    await sendUserMessage(sessionId, 'take it back');
    await waitFor(() => fake.inputs.length >= 2);
    expect(isClaudeRunning(sessionId)).toBe(true);

    const { interrupted, cancelled } = await interruptClaude(sessionId);
    expect(interrupted).toBe(false);
    expect(cancelled).toEqual([{ text: 'take it back', attachments: [] }]);
    expect(isClaudeRunning(sessionId)).toBe(false);

    stopSession(sessionId);
  });

  it('ends the optimistic turn even when the CLI reports the cancel before confirming it', async () => {
    // The CLI's `cancelled` lifecycle can be processed while cancelAsyncMessage is
    // still awaited, retiring the entry before the recall is recorded.
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'first');
    await fake.deliver();
    fake.emit(messageStart());
    fake.emit(messageDelta('end_turn'));
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));

    await sendUserMessage(sessionId, 'take it back');
    await waitFor(() => fake.inputs.length >= 2);
    fake.cancelAsyncMessage.mockImplementationOnce(async (uuid: string) => {
      fake.emit(commandLifecycle(uuid, 'cancelled'));
      await waitFor(() => getLiveSessionState(sessionId).pendingMessageIds.length === 0);
      return true;
    });

    const { interrupted, cancelled } = await interruptClaude(sessionId);
    expect(interrupted).toBe(false);
    expect(cancelled).toEqual([{ text: 'take it back', attachments: [] }]);
    expect(isClaudeRunning(sessionId)).toBe(false);

    stopSession(sessionId);
  });

  it('interrupts a read-but-unanswered send without stamping the previous turn', async () => {
    // The agent has read it (nothing to recall) but no turn has opened yet: Stop
    // must still abort what is coming, yet there is no turn of its own to mark
    // "Interrupted".
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'first');
    await fake.deliver();
    fake.emit(messageStart());
    fake.emit(messageDelta('end_turn'));
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));

    await sendUserMessage(sessionId, 'read, not answered');
    await fake.deliver();
    await waitFor(() => getLiveSessionState(sessionId).pendingMessageIds.length === 0);
    expect(isClaudeRunning(sessionId)).toBe(true);

    const { interrupted, cancelled } = await interruptClaude(sessionId);
    expect(interrupted).toBe(false);
    expect(cancelled).toEqual([]);
    expect(fake.cancelAsyncMessage).not.toHaveBeenCalled();
    expect(fake.interrupt).toHaveBeenCalledTimes(1);

    fake.emit(result('error_during_execution'));
    await waitFor(() => !isClaudeRunning(sessionId));

    stopSession(sessionId);
  });

  it('applies a model change live on the next send', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    // Turn 1 with the default (no model override).
    await sendUserMessage(sessionId, 'first');
    await fake.deliver();
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));
    expect(fake.setModel).not.toHaveBeenCalled();

    // The user changes the model; the next send applies it live.
    mockLoadSettings.mockResolvedValue({ ...baseSettings, claudeModel: 'opus' });
    await sendUserMessage(sessionId, 'second');
    await fake.deliver();
    expect(fake.setModel).toHaveBeenCalledWith('opus');

    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));
    stopSession(sessionId);
  });

  it('sets the effort before the first prompt and applies changes live on the next send', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    mockLoadSettings.mockResolvedValue({ ...baseSettings, effortLevel: 'high' });
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'first');
    await fake.deliver();
    expect(fake.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'high' });
    expect(fake.flagSettingsAt).toEqual([0]);
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));

    // Back to the model's default: null clears the CLI's level rather than leaving it.
    mockLoadSettings.mockResolvedValue({ ...baseSettings, effortLevel: null });
    await sendUserMessage(sessionId, 'second');
    await fake.deliver();
    expect(fake.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: null });
    expect(fake.applyFlagSettings).toHaveBeenCalledTimes(2);
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));

    // Unchanged settings send nothing.
    await sendUserMessage(sessionId, 'third');
    await fake.deliver();
    expect(fake.applyFlagSettings).toHaveBeenCalledTimes(2);
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));
    stopSession(sessionId);
  });

  it('resets a fresh CLI to the model default effort when none is configured', async () => {
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'first');
    await fake.deliver();
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));
    expect(fake.applyFlagSettings).toHaveBeenCalledTimes(1);
    expect(fake.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: null });
    expect(fake.flagSettingsAt).toEqual([0]);
    stopSession(sessionId);
  });

  describe('settings that restart the query', () => {
    const PROXY_URL = 'http://127.0.0.1:4000';
    const ASTRA = 'openai/gpt-6-astra';

    beforeEach(() => {
      vi.stubEnv('LLM_PROXY_URL', PROXY_URL);
      resetEnvCache();
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      resetEnvCache();
    });

    /** A factory handing out a fresh fake query per establishment, recording each one's env. */
    function queriesInSequence() {
      const fakes: ReturnType<typeof makeFakeQuery>[] = [];
      const envs: Record<string, string | undefined>[] = [];
      _setQueryFactory((params) => {
        envs.push((params.options as { env: Record<string, string | undefined> }).env);
        const fake = makeFakeQuery();
        fakes.push(fake);
        return fake.factory(params);
      });
      return { fakes, envs };
    }

    async function finishTurn(fake: ReturnType<typeof makeFakeQuery>, sessionId: string) {
      await fake.deliver();
      fake.emit(result());
      await waitFor(() => !isClaudeRunning(sessionId));
    }

    it('restarts an idle query against the proxy instead of switching it live', async () => {
      const { fakes, envs } = queriesInSequence();
      const sessionId = await createRunningSession();

      await sendUserMessage(sessionId, 'first');
      await finishTurn(fakes[0], sessionId);

      mockLoadSettings.mockResolvedValue({ ...baseSettings, claudeModel: ASTRA });
      await sendUserMessage(sessionId, 'second');

      expect(fakes).toHaveLength(2);
      expect(fakes[0].setModel).not.toHaveBeenCalled();
      expect(envs[0].ANTHROPIC_BASE_URL).toBeUndefined();
      expect(envs[1]).toMatchObject({
        ANTHROPIC_BASE_URL: PROXY_URL,
        ANTHROPIC_DEFAULT_FABLE_MODEL: ASTRA,
      });
      await fakes[1].deliver();
      expect(fakes[1].inputs.map((m) => m.message.content)).toEqual(['second']);

      stopSession(sessionId);
    });

    it('waits for the turn to end before restarting', async () => {
      const { fakes } = queriesInSequence();
      const sessionId = await createRunningSession();

      await sendUserMessage(sessionId, 'first');
      await fakes[0].deliver();

      mockLoadSettings.mockResolvedValue({ ...baseSettings, claudeModel: ASTRA });
      await sendUserMessage(sessionId, 'mid-turn');
      expect(fakes).toHaveLength(1);
      expect(fakes[0].setModel).not.toHaveBeenCalled();

      await finishTurn(fakes[0], sessionId);
      await sendUserMessage(sessionId, 'after');
      expect(fakes).toHaveLength(2);

      stopSession(sessionId);
    });

    it('waits for a backgrounded shell to end before restarting', async () => {
      const { fakes } = queriesInSequence();
      const sessionId = await createRunningSession();

      await sendUserMessage(sessionId, 'first');
      await fakes[0].deliver();
      fakes[0].emit({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 't1', task_type: 'local_bash', description: 'pnpm build' }],
        session_id: 's',
        uuid: nextUuid(),
      } as unknown as SDKMessage);
      fakes[0].emit(result());
      await waitFor(() => getLiveSessionState(sessionId).backgroundTasks.length === 1);
      await waitFor(() => !isClaudeRunning(sessionId));

      mockLoadSettings.mockResolvedValue({ ...baseSettings, claudeModel: ASTRA });
      await refreshSessionSettings(sessionId);
      expect(fakes).toHaveLength(1);

      fakes[0].emit(backgroundTasksChanged());
      await waitFor(() => getLiveSessionState(sessionId).backgroundTasks.length === 0);
      await refreshSessionSettings(sessionId);
      expect(fakes).toHaveLength(2);

      stopSession(sessionId);
    });

    it('delivers a prompt sent while the restart is under way to the new query', async () => {
      const { fakes } = queriesInSequence();
      const sessionId = await createRunningSession();

      await sendUserMessage(sessionId, 'first');
      await finishTurn(fakes[0], sessionId);

      mockLoadSettings.mockResolvedValue({ ...baseSettings, claudeModel: ASTRA });
      const restart = refreshSessionSettings(sessionId);
      await sendUserMessage(sessionId, 'during restart');
      await restart;

      expect(fakes).toHaveLength(2);
      await fakes[1].deliver();
      expect(fakes[1].inputs.map((m) => m.message.content)).toEqual(['during restart']);

      stopSession(sessionId);
    });

    it('restarts an idle query when its built-in tools change, so the prompt describes them', async () => {
      const appends: unknown[] = [];
      const fakes: ReturnType<typeof makeFakeQuery>[] = [];
      _setQueryFactory((params) => {
        appends.push((params.options as { systemPrompt: { append: string } }).systemPrompt.append);
        const fake = makeFakeQuery();
        fakes.push(fake);
        return fake.factory(params);
      });
      mockLoadSettings.mockResolvedValue({ ...baseSettings, builtinTools: 'basic' });
      const sessionId = await createRunningSession();

      await sendUserMessage(sessionId, 'first');
      await finishTurn(fakes[0], sessionId);

      mockLoadSettings.mockResolvedValue({ ...baseSettings, builtinTools: 'manage' });
      await sendUserMessage(sessionId, 'second');

      expect(fakes).toHaveLength(2);
      expect(appends[0]).not.toContain('create_session');
      expect(appends[1]).toContain('create_session');
      await fakes[1].deliver();
      expect(fakes[1].inputs.map((m) => m.message.content)).toEqual(['second']);

      stopSession(sessionId);
    });
  });

  it('delivers an app message only to a session with a live query, never reviving one', async () => {
    const fake = makeFakeQuery();
    let established = 0;
    _setQueryFactory((params) => {
      established++;
      return fake.factory(params);
    });
    const sessionId = await createRunningSession();

    await deliverAppMessage(sessionId, 'too early');
    expect(established).toBe(0);
    expect(await messagesFor(sessionId)).toHaveLength(0);

    await sendUserMessage(sessionId, 'hello');
    await fake.deliver();
    fake.emit(result());
    await waitFor(() => !isClaudeRunning(sessionId));
    await deliverAppMessage(sessionId, 'result');
    await fake.deliver();
    expect(fake.inputs.map((m) => m.message.content)).toEqual(['hello', 'result']);

    stopSession(sessionId);
    const before = (await messagesFor(sessionId)).length;
    await deliverAppMessage(sessionId, 'after stop');
    expect(established).toBe(1);
    expect(await messagesFor(sessionId)).toHaveLength(before);
  });

  it('holds a usage alert while the session is idle and delivers it once the session starts working', async () => {
    const usage = await import('./usage');
    const rateLimitState = await import('./rate-limit-state');
    const { usageRunner } = await import('./claude-runner');
    usage.initUsage(usageRunner);
    const fake = makeFakeQuery();
    _setQueryFactory(fake.factory);
    const sessionId = await createRunningSession();
    await testPrisma.session.update({
      where: { id: sessionId },
      data: { usageAlertFiveHour: 80 },
    });

    try {
      await sendUserMessage(sessionId, 'hello');
      await fake.deliver();
      fake.emit(result());
      await waitFor(() => !isClaudeRunning(sessionId));

      await rateLimitState.recordRateLimitReadings([
        {
          limitType: 'five_hour',
          rejected: false,
          authoritative: true,
          utilization: 90,
          resetsAtMs: Date.now() + 60 * 60 * 1000,
        },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fake.inputs).toHaveLength(1);

      await sendUserMessage(sessionId, 'next');
      await waitFor(() => fake.inputs.length === 3);
      expect(fake.inputs[1].message.content).toBe('next');
      expect(fake.inputs[2].message.content).toContain('5-hour limit is 90% used');

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fake.inputs).toHaveLength(3);
    } finally {
      stopSession(sessionId);
      usage._resetUsageState();
      rateLimitState._resetRateLimitState();
    }
  });

  it('stitches a PostToolUse sanitizer finding onto the persisted tool_result message', async () => {
    // End-to-end seam: the real PostToolUse hook records a finding into the
    // per-session map (keyed by tool_use_id), and runSessionLoop attaches it to
    // the matching tool_result block before persisting. Exercises the wiring the
    // pure unit tests can't (hook callback → map → persist).
    const fake = makeFakeQuery();
    let options: unknown;
    _setQueryFactory((p) => {
      options = p.options;
      return fake.factory(p);
    });
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'run a command');
    await fake.deliver();

    // Fire the real hook with tool output containing an invisible zero-width char,
    // exactly as the SDK would post-tool. This records the finding in the map.
    await firePostToolUse(options, 'toolu_x', `value${ZWSP}hidden`);

    // The matching tool_result streams back and is persisted with the badge.
    fake.emit(toolResultMsg('toolu_x', 'value hidden'));
    fake.emit(result());

    await waitFor(async () =>
      (await messagesFor(sessionId)).some((m) => m.type === 'user' && m.content.includes('toolu_x'))
    );

    const rows = await messagesFor(sessionId);
    const toolResultRow = rows.find((m) => m.type === 'user' && m.content.includes('toolu_x'));
    const content = JSON.parse(toolResultRow!.content) as {
      message: {
        content: Array<{
          tool_use_id?: string;
          sanitization?: { removed: boolean; found: string[] };
        }>;
      };
    };
    const block = content.message.content.find((b) => b.tool_use_id === 'toolu_x');
    expect(block?.sanitization).toBeDefined();
    expect(block?.sanitization?.removed).toBe(true);
    expect(block?.sanitization?.found.length).toBeGreaterThan(0);

    await waitFor(() => !isClaudeRunning(sessionId));
    stopSession(sessionId);
  });

  it('keeps the badge when stopSession races a tool_result still in the pushable', async () => {
    // stopSession runs synchronously from the mutation while the output loop may
    // still be parked mid-drain (createPushable drains fully before honoring
    // close), so findings must NOT be discarded there — the queued tool_result
    // still needs its badge. Guards the placement of the teardown clear.
    const fake = makeFakeQuery();
    let options: unknown;
    _setQueryFactory((p) => {
      options = p.options;
      return fake.factory(p);
    });
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'run a command');
    await firePostToolUse(options, 'toolu_race', `value${ZWSP}hidden`);

    // Queue the result and stop in the same tick, before the loop can drain it.
    fake.emit(toolResultMsg('toolu_race', 'value hidden'));
    stopSession(sessionId);

    await waitFor(async () =>
      (await messagesFor(sessionId)).some(
        (m) => m.type === 'user' && m.content.includes('toolu_race')
      )
    );
    const row = (await messagesFor(sessionId)).find(
      (m) => m.type === 'user' && m.content.includes('toolu_race')
    );
    const content = JSON.parse(row!.content) as {
      message: { content: Array<{ sanitization?: { removed: boolean } }> };
    };
    expect(content.message.content[0].sanitization?.removed).toBe(true);
  });

  it('drops sanitizer findings whose tool_result never arrived when the query ends', async () => {
    // A finding is retired only when its tool_result is persisted, so one whose
    // result never streams back (killed mid-tool, CLI crash) would otherwise be
    // held by the session state forever — it survives teardown. Query teardown
    // must clear the map, which is observable as: the revived query's identically
    // keyed tool_result carries no badge.
    const first = makeFakeQuery();
    let options: unknown;
    _setQueryFactory((p) => {
      options = p.options;
      return first.factory(p);
    });
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'run a command');
    await firePostToolUse(options, 'toolu_orphan', `value${ZWSP}hidden`);

    first.end(); // stream ends before the tool_result — the finding is stranded
    await waitFor(() => !isClaudeRunning(sessionId));

    const second = makeFakeQuery();
    _setQueryFactory(second.factory);
    await sendUserMessage(sessionId, 'again');
    await second.deliver();
    second.emit(toolResultMsg('toolu_orphan', 'value hidden'));
    second.emit(result());

    await waitFor(async () =>
      (await messagesFor(sessionId)).some(
        (m) => m.type === 'user' && m.content.includes('toolu_orphan')
      )
    );
    const row = (await messagesFor(sessionId)).find(
      (m) => m.type === 'user' && m.content.includes('toolu_orphan')
    );
    const content = JSON.parse(row!.content) as {
      message: { content: Array<{ sanitization?: unknown }> };
    };
    expect(content.message.content[0].sanitization).toBeUndefined();

    await waitFor(() => !isClaudeRunning(sessionId));
    stopSession(sessionId);
  });

  it('does not attach a sanitization field to a clean tool_result', async () => {
    const fake = makeFakeQuery();
    let options: unknown;
    _setQueryFactory((p) => {
      options = p.options;
      return fake.factory(p);
    });
    const sessionId = await createRunningSession();

    await sendUserMessage(sessionId, 'run a command');
    await fake.deliver();

    // Clean output → hook records nothing → no badge on the tool_result.
    await firePostToolUse(options, 'toolu_clean', 'all good');

    fake.emit(toolResultMsg('toolu_clean', 'all good'));
    fake.emit(result());

    await waitFor(async () =>
      (await messagesFor(sessionId)).some(
        (m) => m.type === 'user' && m.content.includes('toolu_clean')
      )
    );

    const rows = await messagesFor(sessionId);
    const toolResultRow = rows.find((m) => m.type === 'user' && m.content.includes('toolu_clean'));
    const content = JSON.parse(toolResultRow!.content) as {
      message: { content: Array<{ sanitization?: unknown }> };
    };
    expect(content.message.content[0].sanitization).toBeUndefined();

    await waitFor(() => !isClaudeRunning(sessionId));
    stopSession(sessionId);
  });

  it('stopSession during establish does not resurrect the session (no orphan query)', async () => {
    const fake = makeFakeQuery();
    let factoryCalls = 0;
    _setQueryFactory((p) => {
      factoryCalls += 1;
      return fake.factory(p);
    });
    const sessionId = await createRunningSession();

    // Make settings loading hang so we can interleave a stop mid-establish.
    let releaseSettings!: () => void;
    mockLoadSettings.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseSettings = () => resolve({ ...baseSettings });
      })
    );

    const sendResult = sendUserMessage(sessionId, 'hi').then(
      () => 'resolved',
      (e: Error) => e
    );
    // Let ensureSessionQuery reach the awaited (hanging) settings load.
    await new Promise((r) => setTimeout(r, 30));
    // Stop while establishing — deletes the in-memory entry.
    stopSession(sessionId);
    // Release settings; establish should detect the teardown and abort.
    releaseSettings();

    const result = await sendResult;
    expect(result).toBeInstanceOf(Error);
    expect(factoryCalls).toBe(0); // no query was ever created
    expect(isClaudeRunning(sessionId)).toBe(false);
    expect(getLiveSessionState(sessionId).backgroundTasks).toEqual([]);
  });

  it('assigns unique contiguous sequences under concurrent inserts (no collision)', async () => {
    const sessionId = await createRunningSession();
    const N = 50;

    // Fire N inserts for the SAME session concurrently. With a read-then-insert
    // this races on @@unique([sessionId, sequence]); the atomic counter must give
    // each a distinct sequence.
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        insertMessage({
          sessionId,
          id: `msg-${i}`,
          type: 'assistant',
          content: { type: 'assistant', i },
        })
      )
    );

    // Every insert succeeded and got a sequence.
    expect(results.every((r) => r.inserted)).toBe(true);
    const sequences = results.map((r) => r.sequence!).sort((a, b) => a - b);
    expect(sequences).toEqual([...Array(N).keys()]);

    // The DB agrees: N rows with contiguous sequences 0..N-1.
    const rows = await messagesFor(sessionId);
    expect(rows.map((m) => m.sequence)).toEqual([...Array(N).keys()]);

    // The counter points at the next sequence.
    const session = await testPrisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(session.messageSequence).toBe(N);
  });

  it('is idempotent on a duplicate id (no-op, no second row)', async () => {
    const sessionId = await createRunningSession();

    const first = await insertMessage({
      sessionId,
      id: 'dup',
      type: 'user',
      content: { type: 'user', content: 'hi' },
    });
    expect(first).toEqual({ inserted: true, sequence: 0 });

    // Same id again: the create fails on the primary key and it is a no-op.
    const second = await insertMessage({
      sessionId,
      id: 'dup',
      type: 'user',
      content: { type: 'user', content: 'hi' },
    });
    expect(second).toEqual({ inserted: false });

    // The reserved sequence (1) is skipped — the next distinct insert lands at 2.
    // A gap is harmless: pagination orders by sequence and never assumes contiguity.
    const third = await insertMessage({
      sessionId,
      id: 'next',
      type: 'assistant',
      content: { type: 'assistant' },
    });
    expect(third).toEqual({ inserted: true, sequence: 2 });

    // Only the two real rows exist (the duplicate never created one).
    const rows = await messagesFor(sessionId);
    expect(rows.map((m) => m.sequence)).toEqual([0, 2]);
  });
});
