import { useCallback } from 'react';
import { trpc } from '@/lib/trpc';
import { taskHasEndState } from '@/lib/session-status';
import { parseShellCommand } from '@/lib/shell-command';
import { useSessionStreamState } from '@/hooks/useSessionStream';

/**
 * Hook for managing Claude process state: running status, send prompts, interrupt, and commands.
 *
 * The live state is kept by the session stream (useSessionStream).
 */
export function useClaudeState(sessionId: string) {
  const live = useSessionStreamState(sessionId)?.live;

  // Callbacks depend on the stable mutate functions, not the mutation result
  // objects (a new identity every render).
  const { mutateAsync: sendAsync } = trpc.claude.send.useMutation();
  const { mutateAsync: runShellCommandAsync } = trpc.claude.runShellCommand.useMutation();
  const { mutateAsync: interruptAsync, isPending: isInterrupting } =
    trpc.claude.interrupt.useMutation();
  const { mutate: answerMutate } = trpc.claude.answerQuestion.useMutation();
  const { mutate: respondToPlanMutate } = trpc.claude.respondToPlan.useMutation();
  const { mutateAsync: respondToPermissionAsync } = trpc.claude.respondToPermission.useMutation();
  const { mutate: stopBackgroundTaskMutate } = trpc.claude.stopBackgroundTask.useMutation();

  // Returns a promise that rejects if the send fails (e.g. a network blip, or the
  // session no longer running), so the composer can restore the just-typed text
  // instead of losing it to the optimistic clear. A `!` prompt with no
  // attachments runs as a shell command instead, as in the CLI.
  const send = useCallback(
    (prompt: string, attachments: string[] | undefined, listening: boolean) => {
      const command = attachments?.length ? null : parseShellCommand(prompt);
      if (command !== null) return runShellCommandAsync({ sessionId, command });
      return sendAsync({ sessionId, prompt, attachments, listening });
    },
    [sessionId, sendAsync, runShellCommandAsync]
  );

  // Stop the current turn. Resolves with any prompts the server pulled back
  // because the agent hadn't read them yet, so the caller can restore them.
  const interrupt = useCallback(
    () => interruptAsync({ sessionId }).then((result) => result.cancelled),
    [sessionId, interruptAsync]
  );

  const answerQuestion = useCallback(
    (toolUseId: string, answers: Record<string, string>) => {
      answerMutate({ sessionId, toolUseId, answers });
    },
    [sessionId, answerMutate]
  );

  const respondToPlan = useCallback(
    (toolUseId: string, approve: boolean, feedback?: string) => {
      respondToPlanMutate({ sessionId, toolUseId, approve, feedback });
    },
    [sessionId, respondToPlanMutate]
  );

  const respondToPermission = useCallback(
    (toolUseId: string, allow: boolean, feedback?: string) =>
      respondToPermissionAsync({ sessionId, toolUseId, allow, feedback }),
    [sessionId, respondToPermissionAsync]
  );

  const stopBackgroundTask = useCallback(
    (taskId: string) => {
      stopBackgroundTaskMutate({ sessionId, taskId });
    },
    [sessionId, stopBackgroundTaskMutate]
  );

  // `isRunning` means a main-agent turn is active. It doesn't gate input: the
  // composer is disabled only by session status.
  const isRunning = live?.running ?? false;
  // Running background tasks. These never gate input — indicator only.
  const backgroundTasks = live?.backgroundTasks ?? [];

  return {
    isRunning,
    // Ephemeral API-retry status (rate limit / overload).
    retry: live?.retry ?? null,
    backgroundTasks,
    // Only tasks with a knowable end state gate the background-vs-waiting status;
    // a permanently-backgrounded Bash daemon (dev server) shouldn't read as "busy".
    backgroundActive: backgroundTasks.some(taskHasEndState),
    // Ids of messages the SDK has accepted but not yet handed to the agent.
    pendingMessageIds: live?.pendingMessageIds ?? [],
    // Prompts held back by a subscription rate-limit pause.
    queuedMessageIds: live?.queuedMessageIds ?? [],
    // The session's subscription rate-limit pause, or null. Sends still succeed
    // while paused — the server queues them — so this never gates the composer.
    rateLimitHold: live?.rateLimitHold ?? null,
    // Token totals, cost, and context fill; undefined until the first snapshot.
    tokenUsage: live?.tokenUsage,
    send,
    interrupt,
    isInterrupting,
    answerQuestion,
    respondToPlan,
    // Tool calls the permission mode asked the user about.
    permissionRequests: live?.permissionRequests ?? [],
    respondToPermission,
    stopBackgroundTask,
    commands: live?.commands ?? [],
  };
}
