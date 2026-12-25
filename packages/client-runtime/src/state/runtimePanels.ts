import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createRuntimePanelEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    panel: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:runtime-panels:panel",
      tag: WS_METHODS.subscribeRuntimePanel,
      // The server runs a panel's command only while someone listens.
      idleTtlMs: 0,
    }),
    panelCounts: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:runtime-panels:panel-counts",
      tag: WS_METHODS.subscribeRuntimePanelCounts,
      idleTtlMs: 0,
    }),
    runAction: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:runtime-panels:run-action",
      tag: WS_METHODS.runtimePanelRunAction,
    }),
    startRuntime: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:runtimes:start",
      tag: WS_METHODS.runtimesStart,
    }),
    stopRuntime: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:runtimes:stop",
      tag: WS_METHODS.runtimesStop,
    }),
    cancelRuntimeStart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:runtimes:cancel-start",
      tag: WS_METHODS.runtimesCancelStart,
    }),
    resolveDropPaths: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:runtimes:resolve-drop-paths",
      tag: WS_METHODS.runtimesResolveDropPaths,
    }),
  };
}
