import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { msg, useMessages } from "gt-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { runtimePanelEnvironment } from "../../state/runtimePanels";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { NO_ENVIRONMENT } from "./useProjectRuntime";

const FAILURE_TITLES = {
  start: msg("Could not start the runtime"),
  stop: msg("Could not stop the runtime"),
  cancel: msg("Could not cancel the start"),
};

/** Asks first, as a destructive action, and resolves false when the user declines. */
export async function confirmRuntimeAction(text: string, destructive: boolean): Promise<boolean> {
  const confirmed = await settlePromise(() =>
    ensureLocalApi().dialogs.confirm(text, destructive ? { variant: "destructive" } : undefined),
  );
  return confirmed._tag === "Success" && confirmed.value;
}

/** Start, Stop and Cancel for a project's runtime, gated by the caller's permission on the environment. */
export function useRuntimeControls(projectRef: ScopedProjectRef | null) {
  const m = useMessages();
  const environmentId = projectRef?.environmentId ?? NO_ENVIRONMENT;
  const startRuntime = useAtomCommand(runtimePanelEnvironment.startRuntime);
  const stopRuntime = useAtomCommand(runtimePanelEnvironment.stopRuntime);
  const cancelRuntimeStart = useAtomCommand(runtimePanelEnvironment.cancelRuntimeStart);
  const canStart = useAtomValue(runtimePanelEnvironment.startRuntime.permissionAtom(environmentId));
  const canStop = useAtomValue(runtimePanelEnvironment.stopRuntime.permissionAtom(environmentId));
  const canCancel = useAtomValue(
    runtimePanelEnvironment.cancelRuntimeStart.permissionAtom(environmentId),
  );
  const [pending, setPending] = useState<"start" | "stop" | "cancel" | null>(null);

  const run = async (kind: "start" | "stop" | "cancel", projectId: ProjectId) => {
    setPending(kind);
    const command = { start: startRuntime, stop: stopRuntime, cancel: cancelRuntimeStart }[kind];
    const result = await command({
      environmentId,
      input: { projectId },
    });
    setPending(null);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: m(FAILURE_TITLES[kind]),
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
    });
  };

  return {
    pending,
    canStart: canStart && projectRef !== null && pending === null,
    canStop: canStop && projectRef !== null && pending === null,
    // Start stays pending until the runtime is up, so it must not block Cancel.
    canCancel: canCancel && projectRef !== null && pending !== "stop" && pending !== "cancel",
    start: () => {
      if (projectRef !== null) return run("start", projectRef.projectId);
    },
    /** Ends a start in progress. It never stops a runtime that has finished starting, so it does not ask. */
    cancel: () => {
      if (projectRef !== null) return run("cancel", projectRef.projectId);
    },
    /** Confirms first; the caller passes the runtime's display name for the prompt. */
    stop: async (displayName: string) => {
      if (projectRef === null) return;
      const confirmed = await confirmRuntimeAction(
        m(
          msg`Stop ${{ name: displayName }}? Agents, terminals and turns running in it end, including ones started from other devices.`,
        ),
        true,
      );
      if (confirmed) await run("stop", projectRef.projectId);
    },
  };
}
