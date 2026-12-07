'use client';

import Link from 'next/link';
import { BellRing } from 'lucide-react';
import { trpc } from '@/lib/trpc';
import { deriveSessionDisplayStatus } from '@/lib/session-display-status';
import { SessionStatusIcon } from '@/components/SessionStatusIcon';
import { SessionActionButton } from '@/components/SessionActionButton';
import { PrStatusIndicator } from '@/components/PrStatusIndicator';
import { ActionErrorAlert } from '@/components/ActionErrorAlert';
import { useSessionActions } from '@/hooks/useSessionActions';
import { useNowTick } from '@/hooks/useNowTick';
import { formatFullTimestamp } from '@/lib/message-timestamp';
import { formatRelativeTime } from '@/lib/relative-time';
import type { Session } from '@/hooks/useSessionList';

interface SessionListItemProps {
  session: Session;
}

/**
 * Session list item that owns its own mutation state.
 * Each instance tracks its own pending start/stop/archive independently.
 */
export function SessionListItem({ session }: SessionListItemProps) {
  const repoName = session.repoFullName;

  const actions = useSessionActions(session.id);
  const starMutation = trpc.sessions.setStarred.useMutation(actions.handlersFor('star session'));

  const now = useNowTick();
  const lastActivityAt = new Date(session.lastActivityAt);

  // On a phone the name gets the full width and the actions share the timestamp's
  // line; from `sm` up they sit beside the text.
  return (
    <li
      className={`grid grid-cols-[1fr_auto] items-center gap-x-2 px-4 py-3 hover:bg-muted/50 transition-all sm:py-4 ${actions.isArchiving ? 'opacity-50 pointer-events-none' : ''}`}
    >
      <Link href={`/session/${session.id}`} className="col-span-2 flex min-w-0 gap-3 sm:col-span-1">
        <SessionStatusIcon
          status={deriveSessionDisplayStatus(
            session.status,
            session.turnActive,
            session.backgroundActive,
            session.rateLimitPaused
          )}
        />
        <div className="min-w-0">
          <p className="text-sm font-medium text-primary truncate hover:underline">
            {session.name}
          </p>
          <p className="mt-1 text-sm text-muted-foreground truncate">
            {repoName ? (
              <>
                {repoName}
                <span className="mx-1">·</span>
                {session.branch}
              </>
            ) : (
              'No repository'
            )}
          </p>
          {session.attentionSummary && (
            <p className="mt-1 flex items-center gap-1.5 text-sm font-medium text-primary">
              <BellRing className="h-3.5 w-3.5 shrink-0" aria-label="Needs you" />
              <span className="truncate">{session.attentionSummary}</span>
            </p>
          )}
        </div>
      </Link>

      <div className="col-start-2 row-start-2 flex items-center sm:row-span-2 sm:row-start-1">
        {session.pullRequest && (
          <span className="inline-flex h-11 w-11 items-center justify-center">
            <PrStatusIndicator pullRequest={session.pullRequest} />
          </span>
        )}
        {session.canStar && (
          <SessionActionButton
            action={session.starred ? 'unstar' : 'star'}
            onClick={() =>
              starMutation.mutate({ sessionId: session.id, starred: !session.starred })
            }
            isPending={starMutation.isPending}
            variant="ghost"
            className="text-muted-foreground"
          />
        )}
        {session.canStart && (
          <SessionActionButton
            action="start"
            onClick={actions.start}
            isPending={actions.isStarting}
            variant="ghost"
          />
        )}
        {session.canStop && (
          <SessionActionButton
            action="stop"
            onClick={actions.stop}
            isPending={actions.isStopping}
            variant="ghost"
          />
        )}
        {session.canArchive && (
          <SessionActionButton
            action="archive"
            onClick={actions.archive}
            isPending={actions.isArchiving}
            variant="ghost"
            sessionName={session.name}
          />
        )}
      </div>

      <time
        dateTime={lastActivityAt.toISOString()}
        title={formatFullTimestamp(lastActivityAt)}
        className="col-start-1 row-start-2 pl-7 text-xs text-muted-foreground sm:mt-2"
      >
        {formatRelativeTime(lastActivityAt, now)}
      </time>
      <ActionErrorAlert
        error={actions.actionError}
        onDismiss={actions.dismissActionError}
        className="col-span-2 mt-2"
      />
    </li>
  );
}
