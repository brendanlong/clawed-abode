'use client';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { CenteredSpinner } from '@/components/ui/spinner';
import { trpc } from '@/lib/trpc';
import { DEFAULT_SYSTEM_PROMPT } from '@/lib/system-prompt';
import { AdvisorModelCard, ClaudeModelCard, EffortCard } from './global/ModelCards';
import { ApiKeyCard } from './global/ApiKeyCard';
import {
  DefaultPromptCard,
  SystemPromptAppendCard,
  SystemPromptOverrideCard,
} from './global/PromptCards';
import { SettingSourcesCard } from './global/SettingSourcesCard';
import { BuiltinToolsCard } from './global/BuiltinToolsCard';
import { PermissionModeCard } from './global/PermissionModeCard';
import { RateLimitPauseCard } from './global/RateLimitPauseCard';
import { GlobalEnvVarsCard, GlobalMcpServersCard } from './global/ScopedSettingsCards';

export function GeneralTab() {
  const { data: settings, error } = trpc.globalSettings.get.useQuery();

  if (error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{error.message}</AlertDescription>
      </Alert>
    );
  }

  if (!settings) {
    return <CenteredSpinner />;
  }

  return (
    <div className="space-y-6">
      <ClaudeModelCard settings={settings} />
      <EffortCard settings={settings} />
      <AdvisorModelCard settings={settings} />
      <ApiKeyCard hasDbKey={settings.hasClaudeApiKey} hasEnvKey={settings.hasEnvApiKey} />
      <SystemPromptOverrideCard
        currentOverride={settings.systemPromptOverride}
        overrideEnabled={settings.systemPromptOverrideEnabled}
        defaultPrompt={DEFAULT_SYSTEM_PROMPT}
      />
      <SystemPromptAppendCard currentAppend={settings.systemPromptAppend} />
      <SettingSourcesCard current={settings.settingSources} />
      <BuiltinToolsCard builtinToolsEnabled={settings.builtinToolsEnabled} />
      <PermissionModeCard permissionMode={settings.permissionMode} />
      <RateLimitPauseCard />
      <GlobalEnvVarsCard />
      <GlobalMcpServersCard />
      <DefaultPromptCard defaultPrompt={DEFAULT_SYSTEM_PROMPT} />
    </div>
  );
}
