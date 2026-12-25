import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectRuntimeConfig, ProjectRuntimeId } from "@t3tools/contracts/projectRuntimes";
import { getMessages, msg } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export type SaveProjectRuntimeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly interrupted: boolean; readonly message: string };

export function useUpdateRuntimeSettings() {
  return useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
}

export type UpdateRuntimeSettings = ReturnType<typeof useUpdateRuntimeSettings>;

export function useSaveProjectRuntime(environmentId: EnvironmentId) {
  const updateSettings = useUpdateRuntimeSettings();
  return (id: ProjectRuntimeId, config: ProjectRuntimeConfig | null) =>
    saveProjectRuntime(updateSettings, environmentId, id, config);
}

/** Awaits the save, so a caller can show the server's sentence next to the field that caused it. */
export async function saveProjectRuntime(
  updateSettings: UpdateRuntimeSettings,
  environmentId: EnvironmentId,
  id: ProjectRuntimeId,
  config: ProjectRuntimeConfig | null,
): Promise<SaveProjectRuntimeResult> {
  const result = await updateSettings({
    environmentId,
    input: { patch: { runtimes: { [id]: config } } },
  });
  const m = await getMessages();
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    return {
      ok: false,
      interrupted: isAtomCommandInterrupted(result),
      message:
        (error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : null) ??
        m(msg("The save failed. Try reconnecting and saving again.")),
    };
  }
  if (config !== null && result.value.runtimes?.[id] === undefined) {
    return {
      ok: false,
      interrupted: false,
      message: m(msg("This environment does not support runtimes. Update T3 Code on it.")),
    };
  }
  return { ok: true };
}
