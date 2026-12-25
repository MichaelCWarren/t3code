import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { RUN_IN_HOST, type ThreadRunIn } from "@t3tools/contracts/projectRuntimes";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";

import { requiredScopeForRpcMethod } from "../../auth/RpcAuthorization.ts";
import type { OrchestratorV2Error } from "../../orchestration-v2/Orchestrator.ts";
import type { OwningProject } from "../../project/owningProject.ts";
import { withThreadGitPlacement } from "./RuntimeGitRouter.ts";

const GIT_PLACEMENT_METHODS: ReadonlySet<string> = new Set([
  WS_METHODS.subscribeVcsStatus,
  WS_METHODS.subscribeVcsBranch,
  WS_METHODS.vcsRefreshBranch,
  WS_METHODS.vcsRefreshStatus,
  WS_METHODS.vcsPull,
  WS_METHODS.vcsListRefs,
  WS_METHODS.vcsCreateWorktree,
  WS_METHODS.vcsRemoveWorktree,
  WS_METHODS.vcsCreateRef,
  WS_METHODS.vcsSwitchRef,
  WS_METHODS.vcsInit,
  WS_METHODS.gitRunStackedAction,
  WS_METHODS.gitResolvePullRequest,
  WS_METHODS.gitPreparePullRequestThread,
  WS_METHODS.reviewGetBranchCommits,
  WS_METHODS.reviewGetDiffPreview,
  WS_METHODS.reviewGetDiffFileContents,
  WS_METHODS.projectsListEntries,
  WS_METHODS.projectsSearchEntries,
  WS_METHODS.projectsSearchContents,
  WS_METHODS.projectsListIgnoredFiles,
]);

/**
 * Runs a git RPC on the host when it names a host thread or a host draft, so the whole call carries
 * `GitOnHost`.
 */
export class RpcGitPlacement extends RpcMiddleware.Service<RpcGitPlacement>()(
  "t3/server/RpcGitPlacement",
) {}

export const layer = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  lookups: {
    readonly getThreadShell: (
      threadId: ThreadId,
    ) => Effect.Effect<OrchestrationV2ThreadShell | null, OrchestratorV2Error>;
    readonly findOwningProject: (directory: string) => Effect.Effect<OwningProject | undefined>;
  },
) => {
  // A draft has no stored thread, even when the client names its id, so its Host choice is only the
  // client's word. It counts only for a session that could launch a host thread anyway.
  const mayLaunchThreads = scopes.includes(
    requiredScopeForRpcMethod(ORCHESTRATION_V2_WS_METHODS.launchThread),
  );
  const draftPlacement = (runIn: ThreadRunIn | undefined) =>
    runIn === RUN_IN_HOST && mayLaunchThreads ? { runIn } : undefined;
  // A failed lookup must not fall back to project-default routing, which could start the runtime
  // for a host thread.
  const hostPlacement = Effect.fn("RpcGitPlacement.hostPlacement")(function* (
    threadId: ThreadId,
    cwd: string,
    runIn: ThreadRunIn | undefined,
  ) {
    const shell = yield* lookups.getThreadShell(threadId).pipe(Effect.orDie);
    if (shell === null) return draftPlacement(runIn);
    if (shell.runIn !== RUN_IN_HOST) return undefined;
    // threadId and cwd both come from the client: without this check, naming any host thread would
    // move git for an unrelated project onto the host.
    const owner = yield* lookups.findOwningProject(cwd);
    return owner?.projectId === shell.projectId ? shell : undefined;
  });

  return Layer.succeed(RpcGitPlacement)((effect, { rpc, payload }) => {
    if (!GIT_PLACEMENT_METHODS.has(rpc._tag)) return effect;
    const { threadId, cwd, runIn } = payload as {
      threadId?: ThreadId;
      cwd: string;
      runIn?: ThreadRunIn;
    };
    const place = (placement: { readonly runIn?: ThreadRunIn | undefined } | undefined) =>
      placement === undefined ? effect : withThreadGitPlacement(placement)(effect);
    return threadId === undefined
      ? place(draftPlacement(runIn))
      : hostPlacement(threadId, cwd, runIn).pipe(Effect.flatMap(place));
  });
};
