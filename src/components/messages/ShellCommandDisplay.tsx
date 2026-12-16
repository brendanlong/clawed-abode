'use client';

import { SquareTerminal } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import type { ShellCommandResult } from '@/lib/shell-command';
import { CopyButton } from './CopyButton';
import { MessageTimestamp } from './MessageTimestamp';
import { ToolOutputBlock } from './ToolOutputBlock';

/** A `!` command the user ran, with its output, as the agent received it. */
export function ShellCommandDisplay({
  result,
  rawText,
  createdAt,
}: {
  result: ShellCommandResult;
  rawText: string;
  createdAt?: Date;
}) {
  const failed = result.exitCode !== 0;
  const output = [result.stdout, result.stderr].filter((part) => part !== '').join('\n');

  return (
    <div className="w-full max-w-[85%] ml-auto">
      <div className="rounded-lg border bg-card p-3 space-y-2 text-sm">
        <div className="flex items-center gap-2">
          <SquareTerminal className="h-4 w-4 text-green-600 dark:text-green-400 shrink-0" />
          <span className="font-medium">Shell command</span>
          {failed && (
            <Badge variant="destructive" className="text-xs">
              {result.exitCode === null ? 'killed' : `exit ${result.exitCode}`}
            </Badge>
          )}
        </div>
        <pre className="bg-zinc-900 dark:bg-zinc-950 text-green-400 p-2 rounded overflow-x-auto whitespace-pre-wrap break-words font-mono">
          <span className="text-gray-500 select-none">$ </span>
          {result.command}
        </pre>
        <ToolOutputBlock
          output={output === '' ? '(no output)' : output}
          isError={failed}
          wrap
          terminal
          preClassName="font-mono"
        />
      </div>
      <div className="mt-1 flex items-center justify-end gap-1">
        <CopyButton getText={() => rawText} />
        <MessageTimestamp createdAt={createdAt} />
      </div>
    </div>
  );
}
