import { prisma } from '@/lib/prisma';
import {
  DEFAULT_PERMISSION_MODE,
  permissionModeSchema,
  type AppPermissionMode,
} from '@/lib/permission-mode';
import { nullableEffortLevelSchema, type AppEffortLevel } from '@/lib/effort';
import { DEFAULT_PAUSE_THRESHOLD } from '@/lib/rate-limit';
import { DEFAULT_SETTING_SOURCE_FLAGS } from '@/lib/setting-sources';
import type { GlobalSettings, Prisma } from '@/generated/prisma/client';

/** The singleton row's settings columns, with `permissionMode` and `effortLevel` parsed. */
export type GlobalSettingsValues = Omit<
  GlobalSettings,
  'id' | 'createdAt' | 'updatedAt' | 'permissionMode' | 'effortLevel'
> & { permissionMode: AppPermissionMode; effortLevel: AppEffortLevel | null };

type GlobalSettingsPatch = Partial<
  Omit<Prisma.GlobalSettingsCreateInput, 'id' | 'createdAt' | 'updatedAt'>
>;

/** Id of the GlobalSettings singleton row. */
const GLOBAL_SETTINGS_ID = 'global';

/**
 * What every setting reads as before the row exists. Must match the schema's
 * column defaults, which apply once the first write creates the row. A nullable
 * column's null means "use the built-in default" (e.g. `ttsSpeed`), which the
 * consumer resolves, so the UI can still tell "unset" from an explicit value.
 */
export const GLOBAL_SETTINGS_DEFAULTS: Readonly<GlobalSettingsValues> = Object.freeze({
  systemPromptOverride: null,
  systemPromptOverrideEnabled: false,
  systemPromptAppend: null,
  claudeModel: null,
  effortLevel: null,
  advisorModel: null,
  claudeApiKey: null,
  ttsSpeed: null,
  ttsVoice: null,
  voiceAutoSend: true,
  settingSourceUser: DEFAULT_SETTING_SOURCE_FLAGS.user,
  settingSourceProject: DEFAULT_SETTING_SOURCE_FLAGS.project,
  settingSourceLocal: DEFAULT_SETTING_SOURCE_FLAGS.local,
  rateLimitPauseEnabled: false,
  rateLimitPauseThreshold: DEFAULT_PAUSE_THRESHOLD,
  builtinToolsEnabled: true,
  permissionMode: DEFAULT_PERMISSION_MODE,
});

export async function loadGlobalSettings(): Promise<Readonly<GlobalSettingsValues>> {
  const row = await prisma.globalSettings.findUnique({
    where: { id: GLOBAL_SETTINGS_ID },
    omit: { id: true, createdAt: true, updatedAt: true },
  });
  if (!row) return GLOBAL_SETTINGS_DEFAULTS;
  return {
    ...row,
    permissionMode: permissionModeSchema.parse(row.permissionMode),
    effortLevel: nullableEffortLevelSchema.parse(row.effortLevel),
  };
}

/** Write some fields of the singleton row, creating it on first use. */
export async function patchGlobalSettings(patch: GlobalSettingsPatch): Promise<void> {
  await prisma.globalSettings.upsert({
    where: { id: GLOBAL_SETTINGS_ID },
    create: { id: GLOBAL_SETTINGS_ID, ...patch },
    update: patch,
  });
}
