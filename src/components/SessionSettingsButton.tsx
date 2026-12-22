'use client';

import { useState } from 'react';
import { Settings, Cpu, Gauge, PauseCircle, Wrench } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { ModelOverrideField } from '@/components/settings/shared/ModelOverrideField';
import { EffortSelect } from '@/components/settings/shared/EffortSelect';
import { SessionRateLimitPauseFields } from '@/components/SessionRateLimitPauseFields';
import { SessionToolsSwitch } from '@/components/SessionToolsSwitch';
import { Separator } from '@/components/ui/separator';
import { trpc } from '@/lib/trpc';
import { fallbackClaudeModel } from '@/lib/claude-model';
import { globalEffortLabel, nullableEffortLevelSchema } from '@/lib/effort';
import type { Session } from '@/generated/prisma/client';

/**
 * Per-session gear button in the session header. Opens a panel of overrides that
 * apply to this session alone and take precedence over the repo/global settings:
 * the Claude model and effort (see loadMergedSessionSettings), the rate-limit pause (see
 * resolvePausePolicy), and the session-management tools.
 */
export function SessionSettingsButton({
  session,
}: {
  /** `claudeModel`, `effortLevel` and the rate-limit pause fields are per-session overrides; null inherits. */
  session: Pick<
    Session,
    | 'id'
    | 'claudeModel'
    | 'effortLevel'
    | 'rateLimitPauseEnabled'
    | 'rateLimitPauseThreshold'
    | 'sessionToolsEnabled'
  >;
}) {
  const {
    id: sessionId,
    claudeModel,
    effortLevel,
    rateLimitPauseEnabled,
    rateLimitPauseThreshold,
    sessionToolsEnabled,
  } = session;
  const [open, setOpen] = useState(false);
  const { data: globalSettings } = trpc.globalSettings.get.useQuery();

  // The updated row arrives on the session stream.
  const mutation = trpc.sessions.setModel.useMutation();
  const effortMutation = trpc.sessions.setEffort.useMutation();
  const toolsMutation = trpc.sessions.setSessionTools.useMutation();

  const fallbackModel = fallbackClaudeModel(globalSettings);

  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        onClick={() => setOpen(true)}
        title="Session settings"
        className="shrink-0 h-8 w-8"
      >
        <Settings className="h-4 w-4" />
      </Button>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="w-full sm:max-w-lg overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Session Settings</SheetTitle>
            <SheetDescription>Settings that apply only to this session.</SheetDescription>
          </SheetHeader>

          <div className="mt-6 space-y-4">
            <div className="flex items-center gap-2">
              <Cpu className="h-4 w-4 text-muted-foreground" />
              <h3 className="font-medium">Claude Model</h3>
            </div>

            <p className="text-sm text-muted-foreground">
              Overrides the model for this session only. Takes precedence over the repo and global
              models. Applies to the next turn.
            </p>

            <ModelOverrideField
              currentModel={claudeModel}
              defaultModel={fallbackModel}
              onSave={(model, onSuccess) =>
                mutation.mutate({ sessionId, claudeModel: model }, { onSuccess })
              }
              mutation={mutation}
              setButtonLabel="Set Model"
            />

            <Separator />

            <div className="flex items-center gap-2">
              <Gauge className="h-4 w-4 text-muted-foreground" />
              <h3 className="font-medium">Effort</h3>
            </div>

            <p className="text-sm text-muted-foreground">
              How hard the agent works on each turn in this session. Applies to the next turn.
            </p>

            <EffortSelect
              value={nullableEffortLevelSchema.parse(effortLevel)}
              inheritLabel={globalEffortLabel(globalSettings?.effortLevel)}
              onChange={(level) => effortMutation.mutate({ sessionId, effortLevel: level })}
              disabled={effortMutation.isPending}
            />
            {effortMutation.error && (
              <p className="text-sm text-destructive">{effortMutation.error.message}</p>
            )}

            <Separator />

            <div className="flex items-center gap-2">
              <PauseCircle className="h-4 w-4 text-muted-foreground" />
              <h3 className="font-medium">Usage Limits</h3>
            </div>

            <p className="text-sm text-muted-foreground">
              Whether this session parks its work when your subscription window fills, and how
              early. Lower the threshold for low-priority work you want to run on leftovers; turn
              pausing off for work that must not wait.
            </p>

            <SessionRateLimitPauseFields
              sessionId={sessionId}
              rateLimitPauseEnabled={rateLimitPauseEnabled}
              rateLimitPauseThreshold={rateLimitPauseThreshold}
            />

            <Separator />

            <div className="flex items-center gap-2">
              <Wrench className="h-4 w-4 text-muted-foreground" />
              <h3 className="font-medium">Tools</h3>
            </div>

            <SessionToolsSwitch
              checked={sessionToolsEnabled}
              pending={toolsMutation.isPending}
              onCheckedChange={(enabled) => toolsMutation.mutate({ sessionId, enabled })}
            />
            {toolsMutation.error && (
              <p className="text-sm text-destructive">{toolsMutation.error.message}</p>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
