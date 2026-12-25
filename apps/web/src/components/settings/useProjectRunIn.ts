import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { serverEnvironment } from "../../state/server";

export function useProjectRuntimeSettingsSupported(environmentId: EnvironmentId): boolean {
  return useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectRuntimeSettings === true,
  );
}
