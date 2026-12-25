import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeProjectState } from "@t3tools/contracts/projectRuntimeState";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { shallow } from "zustand/shallow";

import { environmentServerConfigsAtom } from "./server";

// Runtime states are stripped from the presentation config, so only runtime widgets re-render on a push.
export const environmentRuntimeStatesAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, ReadonlyArray<RuntimeProjectState>>();
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    if (config.runtimeStates !== undefined) next.set(environmentId, config.runtimeStates);
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<RuntimeProjectState>>>(),
  );
  return previous !== null && shallow(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-environment-runtime-states"));
