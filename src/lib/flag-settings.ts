import type { AppEffortLevel } from './effort';
import { mcpToolDenyRules, type FilteredMcpServer } from './mcp-tool-filter';

/**
 * The settings the app keeps in a session CLI's flag-settings layer, the ones it
 * can change live with `applyFlagSettings` (doc/settings.md).
 */
export interface SessionFlagSettings {
  permissions: { deny: string[] };
  /** Null resets the CLI to the model's default effort. */
  effortLevel: AppEffortLevel | null;
}

/**
 * What a freshly spawned CLI is known to hold: no deny rules. Its effort is
 * unknown, since the CLI picks one from settings files that a later null would
 * reset to the model's default, so the effort is always sent once.
 */
export const FRESH_CLI_FLAG_SETTINGS: Readonly<Partial<SessionFlagSettings>> = Object.freeze({
  permissions: { deny: [] },
});

export function sessionFlagSettings(settings: {
  mcpServers: FilteredMcpServer[];
  effortLevel: AppEffortLevel | null;
}): SessionFlagSettings {
  return {
    permissions: { deny: mcpToolDenyRules(settings.mcpServers) },
    effortLevel: settings.effortLevel,
  };
}

/**
 * The keys of `desired` the CLI doesn't already hold, or null when it holds them
 * all. A key missing from `applied` is unknown (its last apply failed), so it is
 * always sent.
 */
export function flagSettingsToApply(
  applied: Partial<SessionFlagSettings>,
  desired: SessionFlagSettings
): Partial<SessionFlagSettings> | null {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const changes: Partial<SessionFlagSettings> = {};
  if (!same(applied.permissions, desired.permissions)) changes.permissions = desired.permissions;
  if (!same(applied.effortLevel, desired.effortLevel)) changes.effortLevel = desired.effortLevel;
  return Object.keys(changes).length > 0 ? changes : null;
}
