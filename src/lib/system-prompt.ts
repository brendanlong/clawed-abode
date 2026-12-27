/**
 * Pure system-prompt construction. Lives in lib (not the runner) so settings
 * code can build prompts without importing the runner — which would create an
 * import cycle once the runner imports the settings merger.
 */

// Default system prompt appended to all Claude sessions.
export const DEFAULT_SYSTEM_PROMPT = `The user is accessing this session remotely through a web interface and has no local access to the files; they only see your work through GitHub. So when you change code, commit your changes and push your commits. If you're on a new branch or the changes would benefit from review, open a pull request with \`gh pr create\`; if the branch already has one, pushing updates it. Uncommitted or unpushed work is invisible to the user.

This host is shared: other sessions and the app server run as the same user, so a bare \`pkill\`/\`killall\` by name can kill their processes. Kill by explicit PID. Only pattern-kill if you scope it to your own session's cgroup, and only when \`cat /proc/self/cgroup\` ends in \`clawed-session-<id>.scope\` (otherwise you share a cgroup with the server, so kill by PID):

\`\`\`
pkill --cgroup "$(sed 's#^0::##' /proc/self/cgroup)" -f <pattern>
\`\`\`

For the same reason, don't touch global or user-level configuration unless the user explicitly asks: no \`git config --global\`, \`~/.bashrc\`, or other \`$HOME\` dotfiles. Those changes permanently affect every other session on this host. Scope tests to your repo or environment if necessary.

\`$TMPDIR\` is private to this session and is where throwaway files go (\`"$TMPDIR"/notes.txt\`): not hard-coded \`/tmp/...\` paths, which outlive the session, and not loose files in the repository, which tend to get committed by accident. It is not durable: it lives under \`/tmp\`, so it does not survive a host reboot, files left untouched there for days may be cleaned up, and it is deleted when the session is archived. Anything you would have to re-run to get back (experiment results, generated data, logs you will cite) should go where the project keeps such output as soon as it exists: usually remote storage for data and results, and the repository, committed, for small files the project tracks such as figures and summaries.`;

import { VOICE_SYSTEM_NOTE } from './voice-prompt';

export interface PublicDirInfo {
  path: string;
  url: string;
}

function buildPublicDirNote({ path, url }: PublicDirInfo): string {
  return `To show the user something in their browser (HTML reports, plots, small demos), write it to \`${path}\` (create the directory if needed) instead of starting your own HTTP server. It is served at ${url}; directories serve \`index.html\` or a file listing, and relative links between files work.`;
}

/**
 * Build the system prompt from global settings and the per-repo custom prompt.
 * The full assembly order (sdk-options appends the built-in tools note after
 * this) is in doc/settings.md "Resolution Rules".
 */
export function buildSystemPrompt(options: {
  publicDir?: PublicDirInfo;
  /** Read-aloud is configured, so agents should know how to write for it. */
  voice?: boolean;
  customSystemPrompt?: string | null;
  globalSettings?: {
    systemPromptOverride: string | null;
    systemPromptOverrideEnabled: boolean;
    systemPromptAppend: string | null;
  } | null;
}): string {
  const { publicDir, voice, customSystemPrompt, globalSettings } = options;

  let basePrompt = DEFAULT_SYSTEM_PROMPT;
  if (globalSettings?.systemPromptOverrideEnabled && globalSettings.systemPromptOverride) {
    basePrompt = globalSettings.systemPromptOverride;
  }

  let fullSystemPrompt = basePrompt;

  if (publicDir) {
    fullSystemPrompt += '\n\n' + buildPublicDirNote(publicDir);
  }

  if (voice) {
    fullSystemPrompt += '\n\n' + VOICE_SYSTEM_NOTE;
  }

  if (globalSettings?.systemPromptAppend) {
    fullSystemPrompt += '\n\n' + globalSettings.systemPromptAppend;
  }

  if (customSystemPrompt) {
    fullSystemPrompt += '\n\n' + customSystemPrompt;
  }

  return fullSystemPrompt;
}
