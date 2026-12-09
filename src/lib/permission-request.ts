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

/**
 * Claude Code's "Dangerous rm operation" safety check asks a person even in
 * bypass mode, almost always over scratch cleanup like `rm -f $TMPDIR/*.log`.
 * A rewrite always gets past it, so the agent gets the reason back instead of
 * the user getting a prompt. Asks forced by the user's own ask rule still go
 * to the user. Returns the deny message, or null to ask as usual.
 */
export function dangerousRmDenial(reason: string | null, forcedByAskRule: boolean): string | null {
  if (forcedByAskRule || !reason?.startsWith('Dangerous rm operation')) return null;
  return `${reason}

Clawed Abode denies these automatically instead of asking the user. Rewrite the command so its target is known before it runs: use an absolute path instead of \`cd\` plus a relative rm, guard each variable with \`\${VAR:?}\` (e.g. \`rm -f "\${TMPDIR:?}"/*.log\`), or use \`find DIR -name 'PATTERN' -delete\`.`;
}
