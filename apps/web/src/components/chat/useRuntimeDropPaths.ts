import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { RUN_IN_HOST } from "@t3tools/contracts/projectRuntimes";
import { fileDisplayName } from "@t3tools/shared/path";
import { getMessages, msg, part, plural, useMessages } from "gt-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { runtimePanelEnvironment } from "../../state/runtimePanels";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

export type DropPathOutcome =
  | { readonly path: string; readonly copiedFrom?: string }
  | { readonly error: string };

/**
 * Returns a resolver for the drop happening now, or null when host paths go in as they are.
 * Only a thread known to run on the host skips the server; anything else asks it.
 */
export function useRuntimeDropPaths(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadRef: ScopedThreadRef;
}) {
  const { environmentId, projectId, threadRef } = input;
  const m = useMessages();
  // A config still loading counts as supported; only a server that says no keeps raw paths.
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config === null || config.environment.capabilities.runtimeDropPaths === true,
  );
  const permitted = useAtomValue(
    runtimePanelEnvironment.resolveDropPaths.permissionAtom(environmentId),
  );
  const resolveDropPaths = useAtomCommand(runtimePanelEnvironment.resolveDropPaths);

  if (projectId === null || !supported || !permitted) return () => null;

  const runsOnHost = () => {
    const thread =
      appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(threadRef)) ??
      useComposerDraftStore.getState().getDraftThreadByRef(threadRef);
    return thread?.runIn === RUN_IN_HOST;
  };

  const resolve = async (paths: ReadonlyArray<string>): Promise<ReadonlyArray<DropPathOutcome>> => {
    if (paths.length === 0) return [];
    // The server may start a stopped runtime first, which can take minutes. A quick answer,
    // as in a project with no runtime, shows no toast.
    let loadingToast: ReturnType<typeof toastManager.add> | undefined;
    const loadingTimer = setTimeout(() => {
      loadingToast = toastManager.add({
        type: "loading",
        title: m(msg("Preparing the dropped items…")),
        timeout: 0,
        data: { threadRef, hideCopyButton: true },
      });
    }, 400);
    const result = await resolveDropPaths({
      environmentId,
      input: { projectId, threadId: threadRef.threadId, paths },
    }).finally(() => {
      clearTimeout(loadingTimer);
      if (loadingToast !== undefined) toastManager.close(loadingToast);
    });
    if (result._tag !== "Success") {
      const error =
        (isAtomCommandInterrupted(result)
          ? null
          : thrownErrorMessage(squashAtomCommandFailure(result), m)) ??
        m(msg("Couldn't check whether the runtime can see this item."));
      return paths.map(() => ({ error }));
    }
    return result.value.map((item, index): DropPathOutcome => {
      switch (item._tag) {
        case "Mapped":
          return { path: item.path };
        case "Copied":
          return { path: item.path, copiedFrom: item.hostPath };
        case "TooLarge":
          return {
            error: m(
              msg`"${{ name: fileDisplayName(paths[index]!) }}" is too big to copy into the runtime. Mount it in the runtime instead.`,
            ),
          };
        case "Failed":
          return { error: item.message };
      }
    });
  };

  return () => (runsOnHost() ? null : resolve);
}

/** Call once the copied paths are in the composer. */
export async function showRuntimeCopiesToast(hostPaths: ReadonlyArray<string>) {
  const copied = [...new Set(hostPaths)];
  if (copied.length === 0) return;
  const m = await getMessages();
  toastManager.add({
    type: "info",
    title: m(msg("The agent works on a copy")),
    description: m(
      msg`${plural(
        { count: copied.length },
        {
          one: part`"${{ name: fileDisplayName(copied[0]!) }}" isn't shared with the runtime, so it was copied there. Changes won't reach the original.`,
          other: part`${{ count: copied.length }} items aren't shared with the runtime, so they were copied there. Changes won't reach the original.`,
        },
      )}`,
    ),
    data: { hideCopyButton: true },
  });
}
