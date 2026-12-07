'use client';

import type { ComponentType } from 'react';
import { Archive, Play, Square, Star } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { cn } from '@/lib/utils';

type ButtonVariant = 'default' | 'secondary' | 'ghost' | 'destructive' | 'outline' | 'link';

interface SessionActionButtonProps {
  action: 'start' | 'stop' | 'archive' | 'star' | 'unstar';
  onClick: () => void;
  isPending: boolean;
  variant?: ButtonVariant;
  sessionName?: string;
  className?: string;
}

const actionConfig: Record<
  SessionActionButtonProps['action'],
  { label: string; pendingLabel: string; icon: ComponentType<{ className?: string }> }
> = {
  start: { label: 'Start', pendingLabel: 'Starting...', icon: Play },
  stop: { label: 'Stop', pendingLabel: 'Stopping...', icon: Square },
  archive: { label: 'Archive', pendingLabel: 'Archiving...', icon: Archive },
  star: { label: 'Star', pendingLabel: 'Starring...', icon: Star },
  unstar: { label: 'Unstar', pendingLabel: 'Unstarring...', icon: FilledStar },
};

function FilledStar({ className }: { className?: string }) {
  return <Star className={cn('text-yellow-500 fill-yellow-500', className)} />;
}

const archiveConfirmTitle = 'Archive session?';
const archiveConfirmDescription = (name: string) =>
  `This will archive the session "${name}" and remove its workspace. You can still view the message history in archived sessions.`;

/**
 * Icon button with a tooltip for a session action (start, stop, archive, star).
 * Archive asks for confirmation.
 */
export function SessionActionButton({
  action,
  onClick,
  isPending,
  variant = 'default',
  sessionName,
  className,
}: SessionActionButtonProps) {
  const config = actionConfig[action];
  const Icon = config.icon;
  const accessibleLabel = isPending ? config.pendingLabel : config.label;
  const isArchive = action === 'archive';

  const button = (
    <Button
      variant={variant}
      size="icon"
      onClick={isArchive ? undefined : onClick}
      disabled={isPending}
      aria-label={accessibleLabel}
      className={cn(isArchive && 'text-muted-foreground', 'h-11 w-11', className)}
    >
      {isPending ? <Spinner size="sm" /> : <Icon />}
    </Button>
  );

  const trigger =
    isArchive && !isPending ? <AlertDialogTrigger asChild>{button}</AlertDialogTrigger> : button;

  const withTooltip = (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent side="top">{accessibleLabel}</TooltipContent>
    </Tooltip>
  );

  if (!isArchive) return withTooltip;

  return (
    <AlertDialog>
      {withTooltip}
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{archiveConfirmTitle}</AlertDialogTitle>
          <AlertDialogDescription>
            {archiveConfirmDescription(sessionName ?? 'this session')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          {/* Radix closes the dialog on Action itself. */}
          <AlertDialogAction onClick={onClick}>Archive</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
