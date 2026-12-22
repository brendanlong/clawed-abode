import type { inferRouterInputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers';
import type { Repo } from '@/components/RepoSelector';
import { NO_REPO_SENTINEL } from '@/lib/repo-full-name';
import { defaultSessionName } from '@/lib/session-name';
import type { FormState } from './form-reducer';

type CreateSessionInput = inferRouterInputs<AppRouter>['sessions']['create'];

/**
 * The branch the session will use: the user's pick, else the repo's default once
 * branches have loaded. An empty repo lists no branches and so has none to use.
 */
export function resolveBranch(
  selectedBranch: string,
  branchList: { branches: string[]; defaultBranch: string } | undefined
): string {
  if (selectedBranch) return selectedBranch;
  return branchList && branchList.branches.length > 0 ? branchList.defaultBranch : '';
}

/** The name used when the user leaves the session name blank. */
export function formDefaultSessionName(repo: Repo, branch: string): string {
  return defaultSessionName(repo.fullName === NO_REPO_SENTINEL ? null : repo.fullName, branch);
}

/**
 * The `sessions.create` input for the form and its resolved branch, or null while
 * the form can't be submitted (no repo choice yet, or a repo with no branch).
 */
export function buildCreateSessionInput(
  form: FormState,
  branch: string
): CreateSessionInput | null {
  const repo = form.selectedRepo;
  if (!repo) return null;

  const isNoRepo = repo.fullName === NO_REPO_SENTINEL;
  if (!isNoRepo && !branch) return null;

  return {
    name: form.sessionName || formDefaultSessionName(repo, branch),
    repoFullName: isNoRepo ? undefined : repo.fullName,
    branch: isNoRepo ? undefined : branch,
    initialPrompt: form.initialPrompt.trim() || undefined,
    initialAttachments:
      form.attachments.length > 0 ? form.attachments.map((a) => a.storedName) : undefined,
    claudeModel: form.claudeModel?.trim() || undefined,
    effortLevel: form.effortLevel ?? undefined,
    sessionToolsEnabled: form.sessionToolsEnabled,
  };
}
