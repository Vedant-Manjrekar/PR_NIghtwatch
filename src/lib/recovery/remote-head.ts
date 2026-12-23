import type { AppConfig } from "@/config/env";
import { GitWorkspaceManager } from "@/lib/agents/coding-worker/workspace";
import { ValidationError } from "@/lib/errors";

export interface RemoteHeadCheckInput {
  prNumber: number;
  workspaceId: string;
  headBranch: string;
  baseBranch: string;
  originalHeadSha: string;
}

/** Read-only remote observation; recovery and manual resume never push. */
export type RemoteHeadReader = (input: RemoteHeadCheckInput) => Promise<string>;

export function createRemoteHeadReader(config: AppConfig): RemoteHeadReader {
  const workspaceManager = new GitWorkspaceManager(config);
  return async (input) => {
    if (input.headBranch === input.baseBranch) {
      throw new ValidationError(
        `Refusing to inspect base branch '${input.baseBranch}' as a push target`
      );
    }
    const workspace = await workspaceManager.resolveExistingWorkspace?.({
      workspaceId: input.workspaceId,
      expectedPrNumber: input.prNumber,
    });
    if (!workspace) {
      throw new Error(
        `Workspace '${input.workspaceId}' could not be resolved for read-only remote verification`
      );
    }
    return workspaceManager.fetchRemoteBranchHead(
      workspace.workspacePath,
      input.headBranch
    );
  };
}

export async function assertRemoteHeadUnchanged(
  reader: RemoteHeadReader | undefined,
  input: RemoteHeadCheckInput
): Promise<void> {
  if (!reader) {
    return;
  }
  const remoteHeadSha = (await reader(input)).trim();
  if (remoteHeadSha !== input.originalHeadSha) {
    const error = new Error(
      `Remote branch '${input.headBranch}' moved from ${input.originalHeadSha} to ${remoteHeadSha}. Refusing to resume or push.`
    ) as Error & { code?: string };
    error.code = "STALE_BRANCH";
    throw error;
  }
}
