import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ProjectRuntimeConfig,
  RuntimeProjectState,
  RuntimeStoppedBy,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useQuietThreadShell } from "../../state/entities";
import { environmentRuntimeStatesAtom } from "../../state/runtimeStates";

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
  if (pushed === undefined) return null;
  const byId: Readonly<Record<string, ProjectRuntimeConfig>> | undefined = runtimes;
  const config = byId?.[pushed.runtimeId];
  return {
    runtimeId: pushed.runtimeId,
    displayName: config?.displayName ?? pushed.runtimeId,
    state: pushed.state,
    source: pushed.source,
    since: pushed.since,
    message: pushed.message,
    progress: pushed.progress,
    pathCheck: pushed.pathCheck,
    stoppedBy: pushed.stoppedBy,
    config,
  };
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
