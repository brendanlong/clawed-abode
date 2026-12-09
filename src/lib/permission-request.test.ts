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
  const rewritable = [
    'Dangerous rm operation on possibly-empty variable path: $TMPDIR/*.cnt in `rm -f $TMPDIR/*.cnt` (use a literal path: $TMPDIR is normally set, so a guard would not stop this)',
    'Dangerous rm operation on possibly-empty variable path: $d/* (empty variable can remove everything) in `rm -rf $d/*` (rewrite it as "${d:?}"/* or use a literal path)',
    "Dangerous rm operation on 'rr/*': Claude Code can't follow the directory changes in this command, so it can't tell what that would remove",
  ];
  const forTheUser = [
    'Dangerous rm operation on working directory or its ancestor: /home/user/repo',
    'Dangerous rm operation on critical path: /',
    'Dangerous rm operation on possibly-empty variable path: $d/x in `rm -rf $d/x` (use a literal path: $d is set in this command from `dirname "$f"`, which can be /)',
    'Force push',
  ];

  it.each(rewritable)('denies a rewritable rm back to the agent with its reason: %s', (reason) => {
    expect(dangerousRmDenial(reason, false)).toContain(reason);
  });

  it.each(forTheUser)('leaves asks a rewrite cannot fix to the user: %s', (reason) => {
    expect(dangerousRmDenial(reason, false)).toBeNull();
  });

  it('leaves asks forced by an ask rule, or without a reason, to the user', () => {
    expect(dangerousRmDenial(rewritable[0], true)).toBeNull();
    expect(dangerousRmDenial(null, false)).toBeNull();
  });
});
