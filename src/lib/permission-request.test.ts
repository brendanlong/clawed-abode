import { describe, expect, it } from 'vitest';
import {
  dangerousRmDenial,
  permissionAttentionSummary,
  permissionInputPreview,
  type PermissionRequest,
} from './permission-request';

const request = (overrides: Partial<PermissionRequest> = {}): PermissionRequest => ({
  toolUseId: 't',
  toolName: 'Bash',
  input: {},
  title: null,
  description: null,
  reason: null,
  agentId: null,
  ...overrides,
});

describe('permissionInputPreview', () => {
  it('shows the command or path a call acts on, and the whole input otherwise', () => {
    expect(permissionInputPreview({ command: 'git push', description: 'Push' })).toBe('git push');
    expect(permissionInputPreview({ file_path: '/etc/hosts', content: 'x' })).toBe('/etc/hosts');
    expect(JSON.parse(permissionInputPreview({ query: 'q' }))).toEqual({ query: 'q' });
  });
});

describe('permissionAttentionSummary', () => {
  it('uses the CLI prompt sentence, falling back to the tool name, on one line', () => {
    expect(permissionAttentionSummary(request({ title: 'Claude wants to\nrun ls' }))).toBe(
      'Permission needed: Claude wants to run ls'
    );
    expect(permissionAttentionSummary(request())).toBe(
      'Permission needed: Claude wants to use Bash'
    );
  });
});

describe('dangerousRmDenial', () => {
  const rmReason =
    "Dangerous rm operation on 'rr/*': Claude Code can't follow the directory changes";

  it("turns Claude Code's dangerous-rm check into rewrite advice that keeps the reason", () => {
    const message = dangerousRmDenial(rmReason, false);
    expect(message).toContain(rmReason);
    expect(message).toContain('${VAR:?}');
  });

  it('leaves other asks, and asks forced by an ask rule, to the user', () => {
    expect(dangerousRmDenial(rmReason, true)).toBeNull();
    expect(dangerousRmDenial('Force push', false)).toBeNull();
    expect(dangerousRmDenial(null, false)).toBeNull();
  });
});
