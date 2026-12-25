import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { VcsThread } from "@t3tools/client-runtime/state/vcs";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectRuntimeConfig, ThreadRunIn } from "@t3tools/contracts/projectRuntimes";
import type { RuntimeProjectState, RuntimeStoppedBy } from "@t3tools/contracts/projectRuntimeState";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useQuietThreadShell } from "../../state/entities";
import { environmentRuntimeStatesAtom } from "../../state/runtimeStates";
import { projectRuntimeView } from "./runtimePanel.logic";

export const NO_ENVIRONMENT = "" as EnvironmentId;

export interface ProjectRuntimeView {
  readonly runtimeId: string;
  readonly displayName: string;
  readonly state: RuntimeProjectState["state"];
  readonly source: RuntimeProjectState["source"];
  /** When `state` last changed. */
  readonly since: string;
  readonly message: string | undefined;
  readonly progress: string | undefined;
  readonly pathCheck: RuntimeProjectState["pathCheck"];
  readonly stoppedBy: RuntimeStoppedBy | undefined;
  /** Undefined when settings no longer list the runtime the project is set to. */
  readonly config: ProjectRuntimeConfig | undefined;
}

/** Null for a host project: the server pushes a state only for projects that run in a runtime. */
export function useProjectRuntime(projectRef: ScopedProjectRef | null): ProjectRuntimeView | null {
  const environmentId = projectRef?.environmentId ?? NO_ENVIRONMENT;
  const projectId = projectRef?.projectId;
  const pushed = useAtomValue(environmentRuntimeStatesAtom, (states) =>
    states.get(environmentId)?.find((entry) => entry.projectId === projectId),
  );
  const runtimes = useEnvironmentSettings(environmentId, (settings) => settings.runtimes);
  return pushed === undefined ? null : projectRuntimeView(pushed, runtimes);
}

/** A thread's project, whether the server has the thread or it is still a draft. */
export function useThreadProjectRef(
  threadRef: ScopedThreadRef | null,
): { readonly projectRef: ScopedProjectRef; readonly worktreePath: string | null } | null {
  const serverThread = useQuietThreadShell(threadRef);
  const draftThread = useComposerDraftStore((store) =>
    threadRef === null ? null : store.getDraftThreadByRef(threadRef),
  );
  const thread = serverThread ?? draftThread;
  if (thread === null) return null;
  return {
    projectRef: scopeProjectRef(thread.environmentId, thread.projectId),
    worktreePath: thread.worktreePath,
  };
}

/** Where a thread runs when it is not the project's Run in: the server's value wins over the draft's. */
export function useThreadRunIn(threadRef: ScopedThreadRef): ThreadRunIn | undefined {
  return useVcsThread(threadRef)?.runIn;
}

/** The thread, or its draft before the first message, that places git for the thread's files. */
export function useVcsThread(threadRef: ScopedThreadRef | null): VcsThread | null {
  const serverThread = useQuietThreadShell(threadRef);
  const draftThread = useComposerDraftStore((store) =>
    threadRef ? store.getDraftThreadByRef(threadRef) : null,
  );
  return serverThread ?? draftThread;
}

/**
 * File listings and searches name the thread even before its shell loads, so the server places a
 * stored thread by its id. Placement-keyed VCS atoms must not get it: they would file the id under
 * the project-default key.
 */
export function useListingThread(threadRef: ScopedThreadRef | null): VcsThread | null {
  const runIn = useVcsThread(threadRef)?.runIn;
  const threadId = threadRef?.threadId;
  return threadId === undefined ? null : { id: threadId, runIn };
}
