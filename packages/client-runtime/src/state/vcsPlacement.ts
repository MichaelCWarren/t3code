import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RUN_IN_HOST, type ThreadRunIn } from "@t3tools/contracts/projectRuntimes";

export type VcsRunIn = ThreadRunIn | null;

/** A draft may have no `id`, so only its `runIn` places its git. */
export interface VcsThread {
  readonly id?: ThreadId | undefined;
  readonly runIn?: ThreadRunIn | undefined;
}

export const vcsPlacementKey = (environmentId: EnvironmentId, cwd: string, runIn: VcsRunIn) =>
  JSON.stringify([environmentId, cwd, runIn]);

/** A stored thread's id wins on the server; `runIn` places a draft, or an id the server no longer has. */
export const vcsPlacementInput = (
  thread: VcsThread | null | undefined,
): { readonly threadId?: ThreadId; readonly runIn?: ThreadRunIn } => ({
  ...(thread?.id === undefined ? {} : { threadId: thread.id }),
  ...(thread?.runIn === RUN_IN_HOST ? { runIn: thread.runIn } : {}),
});

/**
 * Shared reads are keyed by placement, not thread, so each key remembers the
 * latest thread seen for it and sends that id on its requests.
 */
export function createVcsPlacementThreads() {
  const threadIds = new Map<string, ThreadId>();
  return {
    remember: (environmentId: EnvironmentId, cwd: string, thread: VcsThread | null | undefined) => {
      const runIn = thread?.runIn ?? null;
      if (thread?.id !== undefined) {
        threadIds.set(vcsPlacementKey(environmentId, cwd, runIn), thread.id);
      }
      return runIn;
    },
    withPlacement: <T extends object>(
      environmentId: EnvironmentId,
      cwd: string,
      runIn: VcsRunIn,
      payload: T,
    ): T & { readonly threadId?: ThreadId; readonly runIn?: ThreadRunIn } => ({
      ...payload,
      ...vcsPlacementInput({
        id: threadIds.get(vcsPlacementKey(environmentId, cwd, runIn)),
        runIn: runIn ?? undefined,
      }),
    }),
  };
}
