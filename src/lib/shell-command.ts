/**
 * `!` shell commands typed into the composer (as in the Claude Code CLI): the
 * server runs the command and sends the agent its output in the CLI's own
 * transcript format, which the model already reads as "the user ran this".
 */

export interface ShellCommandResult {
  command: string;
  stdout: string;
  stderr: string;
  /** Null when the process was killed by a signal. */
  exitCode: number | null;
}

/** Whether a draft is in shell-command mode: it starts with `!`, as in the CLI. */
export function isShellCommandDraft(text: string): boolean {
  return text.trimStart().startsWith('!');
}

/** The command a prompt asks to run, or null when it isn't a `!` command. */
export function parseShellCommand(prompt: string): string | null {
  if (!isShellCommandDraft(prompt)) return null;
  const command = prompt.trim().slice(1).trim();
  return command === '' ? null : command;
}

/** The prompt the agent receives for a finished command. */
export function formatShellCommandPrompt(result: ShellCommandResult): string {
  const exit =
    result.exitCode === 0 ? '' : `<bash-exit-code>${result.exitCode ?? 'killed'}</bash-exit-code>`;
  return (
    `<bash-input>${result.command}</bash-input>\n` +
    `<bash-stdout>${result.stdout}</bash-stdout><bash-stderr>${result.stderr}</bash-stderr>${exit}`
  );
}

const PROMPT_PATTERN =
  /^<bash-input>([\s\S]*?)<\/bash-input>\n<bash-stdout>([\s\S]*)<\/bash-stdout><bash-stderr>([\s\S]*)<\/bash-stderr>(?:<bash-exit-code>(\d+|killed)<\/bash-exit-code>)?$/;

/** Inverse of {@link formatShellCommandPrompt}, for rendering the transcript. */
export function parseShellCommandPrompt(text: string): ShellCommandResult | null {
  const match = PROMPT_PATTERN.exec(text);
  if (!match) return null;
  const [, command, stdout, stderr, exit] = match;
  return {
    command,
    stdout,
    stderr,
    exitCode: exit === undefined ? 0 : exit === 'killed' ? null : Number(exit),
  };
}

/**
 * Keeps the last `limit` characters written to a stream, so a chatty command
 * can't grow the prompt (or the server's memory) without bound. The tail is
 * kept because that's where errors and summaries usually are.
 */
export class OutputTail {
  private text = '';
  private dropped = 0;

  constructor(private readonly limit: number) {}

  append(chunk: string): void {
    this.text += chunk;
    if (this.text.length > this.limit) {
      this.dropped += this.text.length - this.limit;
      this.text = this.text.slice(-this.limit);
    }
  }

  toString(): string {
    return this.dropped > 0
      ? `[${this.dropped} earlier characters omitted]\n${this.text}`
      : this.text;
  }
}
