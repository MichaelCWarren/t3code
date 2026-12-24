import { RegistryContext } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
<<<<<<< HEAD
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
=======
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
>>>>>>> refs/upstream-tags/v0.1.18-nightly.20261224.6733^{commit}
import { useCallback, useContext } from "react";

import { vcsEnvironment } from "../../state/vcs";

export function useRefreshBranchesOnFocus(
  environmentId: EnvironmentId | undefined,
  cwd: string | null | undefined,
  threadId?: ThreadId,
) {
  const registry = useContext(RegistryContext);
  useFocusEffect(
    useCallback(() => {
      if (environmentId === undefined || !cwd) return;
      void runAtomCommand(
        registry,
        vcsEnvironment.refreshLocalStatusForPicker,
        { environmentId, input: { cwd, threadId } },
        { reportFailure: false },
      );
    }, [cwd, environmentId, registry, threadId]),
  );
}
