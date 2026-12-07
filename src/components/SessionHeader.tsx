'use client';

import Link from 'next/link';
import { ChevronLeft, Mic } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SessionStatusToggle } from '@/components/SessionStatusToggle';
import { SessionActionButton } from '@/components/SessionActionButton';
import { EditableSessionName } from '@/components/EditableSessionName';
import { VoiceAutoReadToggle } from '@/components/voice/VoiceAutoReadToggle';
import { OpenInEditorButton } from '@/components/OpenInEditorButton';
import { SessionSettingsButton } from '@/components/SessionSettingsButton';
import { PrStatusIndicator } from '@/components/PrStatusIndicator';
import { Logo } from '@/components/Logo';
import type { Session } from '@/generated/prisma/client';
import type { SessionView } from '@/lib/session-view';

interface SessionHeaderProps {
  session: SessionView<Session>;
  onStart?: () => void;
  onStop?: () => void;
  onArchive?: () => void;
  onRename?: (name: string) => void;
  isStarting?: boolean;
  isStopping?: boolean;
  isArchiving?: boolean;
  voiceEnabled?: boolean;
  autoRead?: boolean;
  onAutoReadToggle?: (value: boolean) => void;
  onToggleVoiceMode?: () => void;
  voiceModeActive?: boolean;
  /** Animates the logo while the agent is busy. */
  isWorking?: boolean;
}

export function SessionHeader({
  session,
  onStart,
  onStop,
  onArchive,
  onRename,
  isStarting,
  isStopping,
  isArchiving = false,
  voiceEnabled = false,
  autoRead = false,
  onAutoReadToggle,
  onToggleVoiceMode,
  voiceModeActive = false,
  isWorking = false,
}: SessionHeaderProps) {
  const repoName = session.repoFullName;

  return (
    <div className="border-b bg-background px-2 py-2 sm:px-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Button variant="ghost" className="shrink-0 gap-1 px-2" asChild>
            <Link href="/" aria-label="Back to sessions">
              <ChevronLeft className="w-5 h-5" />
              <Logo isWorking={isWorking} />
            </Link>
          </Button>
          <div className="min-w-0">
            <EditableSessionName name={session.name} onRename={onRename} />
            {(repoName || session.agentName) && (
              <p className="text-sm text-muted-foreground truncate flex items-center gap-2">
                {repoName && <span className="truncate">{repoName}</span>}
                {session.agentName && (
                  <span
                    className="font-mono text-xs truncate"
                    title="Name other Claude sessions use to message this one"
                  >
                    @{session.agentName}
                  </span>
                )}
                {session.pullRequest && <PrStatusIndicator pullRequest={session.pullRequest} />}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {session.status !== 'archived' && <SessionSettingsButton session={session} />}
          <OpenInEditorButton sessionId={session.id} />
          {voiceEnabled && onToggleVoiceMode && (
            <Button
              variant={voiceModeActive ? 'secondary' : 'ghost'}
              size="icon"
              onClick={onToggleVoiceMode}
              title={voiceModeActive ? 'Exit voice mode' : 'Enter voice mode'}
              className="shrink-0 h-8 w-8"
            >
              <Mic className="h-4 w-4" />
            </Button>
          )}
          {voiceEnabled && onAutoReadToggle && (
            <VoiceAutoReadToggle autoRead={autoRead} onToggle={onAutoReadToggle} />
          )}
          <SessionStatusToggle
            status={session.status}
            onStart={session.canStart ? onStart : undefined}
            onStop={session.canStop ? onStop : undefined}
            isStarting={isStarting}
            isStopping={isStopping}
          />
          {session.canArchive && onArchive && (
            <SessionActionButton
              action="archive"
              onClick={onArchive}
              isPending={isArchiving}
              variant="ghost"
              sessionName={session.name}
              className="h-8 w-8"
            />
          )}
        </div>
      </div>
    </div>
  );
}
