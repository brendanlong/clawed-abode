'use client';

import { SessionActionButton } from '@/components/SessionActionButton';
import { SessionStatusBadge } from '@/components/SessionStatusBadge';
import { deriveSessionDisplayStatus } from '@/lib/session-display-status';

interface SessionStatusToggleProps {
  status: string;
  /** Passed only when the server says the session can be started / stopped; otherwise the status renders as a badge. */
  onStart?: () => void;
  onStop?: () => void;
  isStarting?: boolean;
  isStopping?: boolean;
}

/** The stop or start button for a session that allows one; otherwise its status as a badge. */
export function SessionStatusToggle({
  status,
  onStart,
  onStop,
  isStarting = false,
  isStopping = false,
}: SessionStatusToggleProps) {
  if (onStop) {
    return (
      <SessionActionButton
        action="stop"
        variant="ghost"
        className="h-8 w-8"
        onClick={onStop}
        isPending={isStopping}
      />
    );
  }
  if (onStart) {
    return (
      <SessionActionButton
        action="start"
        variant="ghost"
        className="h-8 w-8"
        onClick={onStart}
        isPending={isStarting}
      />
    );
  }
  return <SessionStatusBadge status={deriveSessionDisplayStatus(status, false)} />;
}
