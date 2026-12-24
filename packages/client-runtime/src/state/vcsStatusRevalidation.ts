// oxlint-disable effecttsgo/global-timers -- The wake debounce runs in an atom subscription, outside an Effect runtime.
<<<<<<< HEAD
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
=======
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
>>>>>>> refs/upstream-tags/v0.1.18-nightly.20261224.6733^{commit}

import { type AtomCommand, type AtomCommandResult, runAtomCommand } from "./runtime.ts";
import {
  createVcsPlacementThreads,
  vcsPlacementKey,
  type VcsRunIn,
  type VcsThread,
} from "./vcsPlacement.ts";

export interface VcsStatusRevalidationTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly thread?: VcsThread | null;
}

interface PlacementTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly runIn: VcsRunIn;
}

/**
 * One atom per checkout, so controls showing it share one cadence. Refreshes on
 * `subscribeWake` (debounced) and whenever `connected`, if given, is true on
 * mount or turns true. Listening ends with the last subscriber.
 */
export function createVcsStatusRevalidationAtomFamily<
  R,
  TInput extends { readonly cwd: string; readonly threadId?: ThreadId } = {
    readonly cwd: string;
  },
>(input: {
  readonly refreshStatus: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: TInput },
    R,
    unknown
  >;
  readonly makeInput?: (cwd: string) => TInput;
  readonly connected?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly subscribeWake?: (wake: () => void) => () => void;
  readonly wakeDebounceMs?: number;
  readonly onRefreshed?: (result: AtomCommandResult<R, unknown>) => void;
}) {
  const placementThreads = createVcsPlacementThreads();
  const family = Atom.family((target: PlacementTarget) => {
    const { environmentId, cwd, runIn } = target;
    const key = vcsPlacementKey(environmentId, cwd, runIn);

    const refresh = async (registry: AtomRegistry.AtomRegistry) => {
      const refreshInput = placementThreads.withPlacement(
        environmentId,
        cwd,
        runIn,
        input.makeInput?.(cwd) ?? { cwd },
      ) as TInput;
      const result = await runAtomCommand(
        registry,
        input.refreshStatus,
        { environmentId, input: refreshInput },
        { reportFailure: false },
      );
      input.onRefreshed?.(result);
    };

    const wakeAtom = Atom.make((get) => {
      const subscribeWake = input.subscribeWake;
      if (subscribeWake === undefined) return;
      const registry = get.registry;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unsubscribe = subscribeWake(() => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          void refresh(registry);
        }, input.wakeDebounceMs ?? 0);
      });
      get.addFinalizer(() => {
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe();
      });
    }).pipe(Atom.withLabel(`vcs-status-revalidation:wake:${key}`));

    return Atom.make((get) => {
      get(wakeAtom);
      const connected = input.connected;
      // Rebuilds only when the connection flag flips, so each reconnect refreshes once.
      if (connected !== undefined && get(connected(environmentId))) {
        void refresh(get.registry);
      }
    }).pipe(Atom.withLabel(`vcs-status-revalidation:${key}`));
  });
  const idle = Atom.make<void>(undefined).pipe(Atom.withLabel("vcs-status-revalidation:idle"));
  return (target: VcsStatusRevalidationTarget | null): Atom.Atom<void> => {
    if (target === null) return idle;
    const { environmentId, cwd } = target;
    const runIn = placementThreads.remember(environmentId, cwd, target.thread);
    return family({ environmentId, cwd, runIn });
  };
}
