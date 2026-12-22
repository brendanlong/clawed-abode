import { describe, it, expect } from 'vitest';
import { FRESH_CLI_FLAG_SETTINGS, flagSettingsToApply, sessionFlagSettings } from './flag-settings';

const filtered = {
  name: 'todo',
  toolFilter: { allowed: ['list'], hidden: ['delete'] },
};

describe('flagSettingsToApply', () => {
  it('sends a fresh CLI its effort even when inheriting, so a settings-file level never applies', () => {
    const desired = sessionFlagSettings({ mcpServers: [], effortLevel: null });
    expect(flagSettingsToApply(FRESH_CLI_FLAG_SETTINGS, desired)).toEqual({ effortLevel: null });
  });

  it('sends nothing once the CLI holds everything', () => {
    const desired = sessionFlagSettings({ mcpServers: [], effortLevel: null });
    expect(flagSettingsToApply(desired, desired)).toBeNull();
  });

  it('sends only the keys that changed', () => {
    const desired = sessionFlagSettings({ mcpServers: [], effortLevel: 'high' });
    expect(flagSettingsToApply(FRESH_CLI_FLAG_SETTINGS, desired)).toEqual({ effortLevel: 'high' });

    const withFilter = sessionFlagSettings({ mcpServers: [filtered], effortLevel: 'high' });
    expect(flagSettingsToApply(desired, withFilter)).toEqual({
      permissions: { deny: ['mcp__todo__delete'] },
    });
  });

  it('sends null to return a CLI to the model default effort', () => {
    const applied = sessionFlagSettings({ mcpServers: [], effortLevel: 'low' });
    const desired = sessionFlagSettings({ mcpServers: [], effortLevel: null });
    expect(flagSettingsToApply(applied, desired)).toEqual({ effortLevel: null });
  });

  it('resends a key whose state is unknown even if it matches the default', () => {
    const desired = sessionFlagSettings({ mcpServers: [], effortLevel: null });
    expect(flagSettingsToApply({ permissions: { deny: [] } }, desired)).toEqual({
      effortLevel: null,
    });
  });
});
