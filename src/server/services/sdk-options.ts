import type {
  HookCallback,
  McpSdkServerConfigWithInstance,
  McpServerConfig,
  Options,
  PermissionResult,
} from '@anthropic-ai/claude-agent-sdk';
import { AGENT_NAME_ENV } from '@/lib/agent-name';
import { env } from '@/lib/env';
import { CLAUDE_CREDENTIAL_ENV_VARS, llmProxyEnv, usesLlmProxy } from '@/lib/llm-proxy';
import { createLogger } from '@/lib/logger';
import { dangerousRmDenial, type PermissionRequest } from '@/lib/permission-request';
import { prToolEffect } from '@/lib/pull-request';
import type { SanitizationInfo } from '@/lib/sanitization';
import {
  CLAUDE_BIN_ENV,
  SESSION_SCOPE_ENV,
  SESSIONS_SLICE,
  SESSIONS_SLICE_ENV,
  sessionScopeUnitName,
} from '@/lib/session-scope';
import { buildAgentEnv } from './agent-env';
import { BUILTIN_MCP_SERVER_NAME, builtinToolsPrompt } from '@/lib/builtin-tools';
import { buildBuiltinMcpServer } from './builtin-mcp';
import type { GptAgentContext } from './gpt-agent';
import type { ShellContext } from './shell-command';
import { sanitizeToolOutputHook } from './input-sanitizer';
import { writeSessionMcpConfig, removeSessionMcpConfig } from './mcp-config-file';
import { linkCreatedPullRequests, scheduleBranchPrRefresh } from './session-branch-pr';
import {
  ensureSessionsSliceLimits,
  getSessionScopeConfig,
  sessionScopeNonce,
} from './session-cgroup';
import { ensureSessionTmpDir } from './session-tmpdir';
import type { MergedSessionSettings } from './settings-merger';

const log = createLogger('sdk-options');

/**
 * A tool call parked in `canUseTool` until the user answers it, matched to the
 * answer by its tool_use id: an interactive tool (AskUserQuestion /
 * ExitPlanMode), or any other call the permission mode asks about.
 */
export type UserInputRequest =
  | { kind: 'interactive'; toolName: string; toolUseId: string; input: Record<string, unknown> }
  | ({ kind: 'permission' } & PermissionRequest);

const INTERACTIVE_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

export interface SdkOptionsResult {
  options: Options;
  /**
   * The systemd scope unit the CLI will run in, or null when cgroup scoping is
   * unavailable. The runner records it on the DB row before the subprocess exists
   * so a crash can always reap it by exact name.
   */
  sessionScope: string | null;
  /**
   * The in-process built-in server, or null when disabled. A live `setMcpServers`
   * must pass it again or the SDK disconnects it.
   */
  builtinMcpServer: McpSdkServerConfigWithInstance | null;
  /** How the user's `!` commands run in this session. */
  shell: ShellContext;
}

/** The record for a live `setMcpServers`: the configured servers plus the built-in one. */
export function buildLiveMcpServersRecord(
  mcpServers: MergedSessionSettings['mcpServers'],
  builtinMcpServer: McpSdkServerConfigWithInstance | null
): Record<string, McpServerConfig> {
  return {
    ...buildMcpServersRecord(mcpServers),
    ...(builtinMcpServer && { [BUILTIN_MCP_SERVER_NAME]: builtinMcpServer }),
  };
}

/** Convert merged MCP server settings into the SDK's record shape. */
export function buildMcpServersRecord(
  mcpServers: MergedSessionSettings['mcpServers']
): Record<string, McpServerConfig> | undefined {
  if (!mcpServers.length) return undefined;
  return Object.fromEntries(
    mcpServers.map((server) => {
      if (server.type === 'stdio') {
        const config: McpServerConfig = { command: server.command };
        if (server.args?.length) (config as { args?: string[] }).args = server.args;
        if (server.env && Object.keys(server.env).length > 0)
          (config as { env?: Record<string, string> }).env = server.env;
        return [server.name, config];
      }
      const config: McpServerConfig = { type: server.type, url: server.url };
      if (server.headers && Object.keys(server.headers).length > 0) {
        (config as { headers?: Record<string, string> }).headers = server.headers;
      }
      return [server.name, config];
    })
  );
}

/**
 * Refuse calls to MCP tools outside their server's allowlist. This is the
 * enforcement; the runner's deny rules only keep the tools the filter knows
 * about out of the agent's context.
 */
function mcpToolFilterHook(isBlocked: (toolId: string) => boolean): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || !isBlocked(input.tool_name)) return {};
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `${input.tool_name} is not in its MCP server's allowed tools (Clawed Abode settings)`,
      },
    };
  };
}

/**
 * Build the SDK query options for a session. Settings bind here (see
 * doc/settings.md "Live vs Restart-Bound").
 */
export async function buildSdkOptions(params: {
  sessionId: string;
  /** Name other Claude sessions address this one by (see doc/claude-sessions.md). */
  agentName: string | null;
  /** Whether the session still has its auto-generated name, so the agent is asked to rename it. */
  sessionNameIsDefault: boolean;
  workingDir: string;
  settings: MergedSessionSettings;
  /** Claude Code conversation to resume, or null to start one under `sessionId`. */
  resumeId: string | null;
  /**
   * Parks a tool call until the user answers it; the turn stays parked until it
   * settles. `signal` aborts when the CLI gives up on the call (e.g. an interrupt).
   */
  waitForUserInput: (request: UserInputRequest, signal: AbortSignal) => Promise<PermissionResult>;
  /** Records sanitizer findings for a tool result, to badge it when persisted. */
  recordSanitization: (toolUseId: string, info: SanitizationInfo) => void;
  /** Whether an MCP tool is outside its server's current allowlist. */
  isMcpToolBlocked: (toolId: string) => boolean;
}): Promise<SdkOptionsResult> {
  const {
    sessionId,
    agentName,
    sessionNameIsDefault,
    workingDir,
    settings,
    resumeId,
    waitForUserInput,
    recordSanitization,
    isMcpToolBlocked,
  } = params;
  const agentEnv = await buildAgentEnv(settings.envVars, settings.claudeApiKey);
  agentEnv.TMPDIR = await ensureSessionTmpDir(sessionId);
  const { builtinTools } = settings;
  if (agentName) agentEnv[AGENT_NAME_ENV] = agentName;
  const proxiedModel = usesLlmProxy(settings.claudeModel) ? settings.claudeModel : null;
  if (proxiedModel) {
    if (!env.LLM_PROXY_URL) {
      throw new Error(`Model "${proxiedModel}" needs an LLM proxy, but LLM_PROXY_URL is unset`);
    }
    for (const name of CLAUDE_CREDENTIAL_ENV_VARS) delete agentEnv[name];
    Object.assign(
      agentEnv,
      llmProxyEnv(proxiedModel, { url: env.LLM_PROXY_URL, key: env.LLM_PROXY_KEY })
    );
  }
  // Run the CLI (and everything it spawns) in a transient systemd user scope so the
  // whole tree is reaped on teardown (doc/claude-sessions.md "Process Reaping").
  const scopeConfig = await getSessionScopeConfig();
  const scope = scopeConfig
    ? { ...scopeConfig, sessionScope: sessionScopeUnitName(sessionId, sessionScopeNonce()) }
    : null;
  // A proxied session's own subagents are already GPT models.
  const gptAgents: GptAgentContext | null =
    env.LLM_PROXY_URL && !proxiedModel
      ? {
          sessionId,
          workingDir,
          settingSources: settings.settingSources,
          env: { ...agentEnv },
          scope,
        }
      : null;
  const shell: ShellContext = { workingDir, env: { ...agentEnv }, scope };
  const mcpServersRecord = buildMcpServersRecord(settings.mcpServers);

  const options: Options = {
    env: agentEnv,
    permissionMode: settings.permissionMode,
    // Lets a live settings change switch the mode to bypassPermissions.
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    cwd: workingDir,
    settingSources: settings.settingSources,
    // snapshot: false keeps the appended prompt rendered fresh on every request.
    // The SDK's default flipped to true in 0.3.266, which records the prompt on a
    // conversation's first request and replays it verbatim through every later
    // `resume` — and we resume every session whose CLI started a conversation, so
    // an edited system prompt would never reach an existing session, breaking the
    // Stop→Start contract in doc/settings.md.
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: builtinTools
        ? `${settings.systemPrompt}\n\n${builtinToolsPrompt(builtinTools, sessionNameIsDefault)}`
        : settings.systemPrompt,
      snapshot: false,
    },
    tools: { type: 'preset', preset: 'claude_code' },
    // Echo user messages the CLI injected itself, e.g. from other sessions.
    extraArgs: { 'replay-user-messages': null },
    // No running-state toggle here: the turn genuinely remains active while parked.
    canUseTool: async (toolName, input, request): Promise<PermissionResult> => {
      const { toolUseID: toolUseId, signal } = request;
      const rmDenial = dangerousRmDenial(
        request.decisionReason ?? null,
        request.matchedAskRule !== undefined
      );
      if (rmDenial) {
        log.info('canUseTool: Denied dangerous rm', { sessionId, toolUseId });
        return { behavior: 'deny', message: rmDenial };
      }
      log.info('canUseTool: Waiting for user input', { sessionId, toolName, toolUseId });
      if (INTERACTIVE_TOOLS.has(toolName)) {
        return await waitForUserInput({ kind: 'interactive', toolName, toolUseId, input }, signal);
      }
      return await waitForUserInput(
        {
          kind: 'permission',
          toolUseId,
          toolName,
          input,
          title: request.title ?? null,
          description: request.description ?? null,
          reason: request.decisionReason ?? null,
          agentId: request.agentID ?? null,
        },
        signal
      );
    },
    hooks: {
      PreToolUse: [{ hooks: [mcpToolFilterHook(isMcpToolBlocked)] }],
      // Sanitize tool output before the model sees it (doc/security.md). Findings
      // are recorded by tool_use_id so the matching tool_result message can carry
      // a "content filtered" badge when it is persisted.
      PostToolUse: [
        {
          hooks: [
            (input) => sanitizeToolOutputHook(input, sessionId, recordSanitization),
            async (input) => {
              if (input.hook_event_name !== 'PostToolUse') return {};
              const effect = prToolEffect(input.tool_name, input.tool_input, input.tool_response);
              if (effect.refresh) scheduleBranchPrRefresh(sessionId, workingDir, effect.pushed);
              if (effect.created.length > 0) {
                void linkCreatedPullRequests(sessionId, effect.created);
              }
              return {};
            },
          ],
        },
      ],
    },
  };

  // cwd MUST be stable across a resume — Claude Code keys sessions by project dir.
  if (resumeId) {
    options.resume = resumeId;
  } else {
    options.sessionId = sessionId;
  }
  if (settings.claudeModel) {
    options.model = settings.claudeModel;
  }

  // MCP config goes through a mode-0600 file, never `options.mcpServers`, which the
  // SDK would put on the argv where secrets leak (doc/settings.md "Secrets").
  if (mcpServersRecord && Object.keys(mcpServersRecord).length > 0) {
    const mcpConfigPath = await writeSessionMcpConfig(sessionId, mcpServersRecord);
    options.extraArgs = { ...options.extraArgs, 'mcp-config': mcpConfigPath };
  } else {
    // Drop any config written on a previous establish so old secrets don't linger.
    await removeSessionMcpConfig(sessionId);
  }

  // The built-in server is the one `options.mcpServers` entry: an in-process SDK
  // instance is registered over the control channel, never serialized onto argv.
  const builtinMcpServer = buildBuiltinMcpServer(sessionId, {
    level: builtinTools,
    gpt: gptAgents,
    images: env.LLM_PROXY_URL ? { sessionId, workingDir } : null,
  });
  if (builtinMcpServer) {
    options.mcpServers = { [BUILTIN_MCP_SERVER_NAME]: builtinMcpServer };
  }

  // The advisor model has no SDK option; it is an ad-hoc `--settings` source,
  // omitted entirely when disabled or proxied (the proxy can't serve it). Wires up
  // `advisor_20260301` on SDK 0.3.196+ (verified by capturing the CLI's outgoing
  // /v1/messages request; re-verify the same way after SDK bumps).
  if (settings.advisorModel && !proxiedModel) {
    options.extraArgs = {
      ...options.extraArgs,
      settings: JSON.stringify({ advisorModel: settings.advisorModel }),
    };
  }

  if (!scope) return { options, sessionScope: null, builtinMcpServer, shell };

  await ensureSessionsSliceLimits();
  options.pathToClaudeCodeExecutable = scope.launcherPath;
  agentEnv[SESSION_SCOPE_ENV] = scope.sessionScope;
  agentEnv[CLAUDE_BIN_ENV] = scope.claudeBin;
  agentEnv[SESSIONS_SLICE_ENV] = SESSIONS_SLICE;
  return { options, sessionScope: scope.sessionScope, builtinMcpServer, shell };
}
