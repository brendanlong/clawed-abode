import { toAttentionSummary } from './session-attention';

/**
 * A tool call the permission mode wouldn't decide on its own, parked until the
 * user allows or denies it (doc/claude-sessions.md "Permission Requests").
 */
export interface PermissionRequest {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** The CLI's prompt sentence, e.g. "Claude wants to read foo.txt". */
  title: string | null;
  description: string | null;
  /** Why it escalated, e.g. the auto-mode classifier's reasoning. */
  reason: string | null;
  /** The subagent that made the call, or null for the main agent. */
  agentId: string | null;
}

export const PERMISSION_DENIED_MESSAGE = 'The user denied permission for this tool call.';

export function permissionRequestTitle(request: PermissionRequest): string {
  return request.title ?? `Claude wants to use ${request.toolName}`;
}

export function permissionAttentionSummary(request: PermissionRequest): string {
  return toAttentionSummary(
    `Permission needed: ${permissionRequestTitle(request)}`,
    'Claude needs permission'
  );
}

/** The part of a tool call's input worth showing in a permission prompt. */
export function permissionInputPreview(input: Record<string, unknown>): string {
  for (const key of ['command', 'file_path', 'path', 'url']) {
    const value = input[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return JSON.stringify(input, null, 2);
}

// The kinds of Claude Code's dangerous-rm check that a rewrite gets past, minus
// the ones where it says a guard won't help (doc/claude-sessions.md).
const REWRITABLE_RM_REASON =
  /^Dangerous rm(?:dir)? operation (?:on possibly-empty variable path|on '[^']*': Claude Code can't follow the directory changes)/;
const UNGUARDABLE_RM_REASON = /is set in this command|Claude Code added a check/;

/** The deny message for an ask the agent should rewrite instead of the user approving, or null. */
export function dangerousRmDenial(reason: string | null, forcedByAskRule: boolean): string | null {
  if (forcedByAskRule || !reason) return null;
  if (!REWRITABLE_RM_REASON.test(reason) || UNGUARDABLE_RM_REASON.test(reason)) return null;
  return `${reason}

Clawed Abode denies these automatically instead of asking the user. Rewrite the command so its target is known before it runs: use an absolute path instead of \`cd\` plus a relative rm, guard each variable with \`\${VAR:?}\` (e.g. \`rm -f "\${TMPDIR:?}"/*.log\`), or use \`find DIR -name 'PATTERN' -delete\`.`;
}
