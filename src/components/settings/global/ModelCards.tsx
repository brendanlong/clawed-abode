'use client';

import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers';
import { useUpdateGlobalSettings } from '../shared/useUpdateGlobalSettings';
import { SettingsCard } from '../shared/SettingsCard';
import { ModelOverrideField } from '../shared/ModelOverrideField';
import { EffortSelect } from '../shared/EffortSelect';

type GlobalSettings = inferRouterOutputs<AppRouter>['globalSettings']['get'];

export function ClaudeModelCard({ settings }: { settings: GlobalSettings }) {
  const mutation = useUpdateGlobalSettings();

  return (
    <SettingsCard
      title="Claude Model"
      description="The Claude model used for all sessions. Overrides the CLAUDE_MODEL environment variable when set."
    >
      <ModelOverrideField
        currentModel={settings.claudeModel}
        defaultModel={settings.defaultClaudeModel}
        onSave={(claudeModel, onSuccess) => mutation.mutate({ claudeModel }, { onSuccess })}
        mutation={mutation}
      />
    </SettingsCard>
  );
}

export function AdvisorModelCard({ settings }: { settings: GlobalSettings }) {
  const mutation = useUpdateGlobalSettings();

  return (
    <SettingsCard
      title="Advisor Model"
      description="The model used by the server-side advisor tool, which Claude can consult for a second opinion during a session. Disabled by default — set a model to enable it for all sessions. Takes effect after a session is stopped and restarted."
    >
      <ModelOverrideField
        currentModel={settings.advisorModel}
        defaultModel={settings.suggestedAdvisorModel}
        emptyLabel="Disabled"
        emptyHint={null}
        setButtonLabel="Enable"
        clearButtonLabel="Disable"
        emptySavesDefault
        onSave={(advisorModel, onSuccess) => mutation.mutate({ advisorModel }, { onSuccess })}
        mutation={mutation}
      />
    </SettingsCard>
  );
}

export function EffortCard({ settings }: { settings: GlobalSettings }) {
  const mutation = useUpdateGlobalSettings();

  return (
    <SettingsCard
      title="Effort"
      description="How hard agents work on each turn: higher effort thinks longer and spends more. Applies to every session without its own effort setting, from its next turn. Models without a level run at the nearest one they have; non-Claude models get the closest reasoning effort their provider offers."
    >
      <div className="space-y-3">
        <EffortSelect
          value={settings.effortLevel}
          inheritLabel="Model default"
          onChange={(effortLevel) => mutation.mutate({ effortLevel })}
          disabled={mutation.isPending}
        />
        {mutation.error && <p className="text-sm text-destructive">{mutation.error.message}</p>}
      </div>
    </SettingsCard>
  );
}
