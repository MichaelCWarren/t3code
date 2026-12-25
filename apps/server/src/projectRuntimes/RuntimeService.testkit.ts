import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  RuntimeNotConfiguredError,
  type RuntimeProjectState,
  type RuntimeRunState,
} from "@t3tools/contracts/projectRuntimeState";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { runtimeMissingError } from "./ProjectRuntimeResolver.ts";
import { RuntimeService } from "./RuntimeService.ts";

export const runtimeState = (input: {
  readonly projectId: ProjectId;
  readonly runtimeId: string;
  readonly state: RuntimeRunState;
}): RuntimeProjectState => ({
  ...input,
  source: "chosen",
  since: "2026-01-01T00:00:00.000Z",
});

const notConfigured = (projectId: ProjectId) =>
  Effect.fail(new RuntimeNotConfiguredError({ projectId }));

/** A runtime service where every project runs on the host, with the given methods replaced. */
export const layerTestWith = (overrides: Partial<RuntimeService["Service"]> = {}) =>
  Layer.succeed(
    RuntimeService,
    RuntimeService.of({
      ensureReady: () => Effect.succeed(null),
      start: notConfigured,
      stop: notConfigured,
      cancelStart: notConfigured,
      check: notConfigured,
      runState: () => Effect.undefined,
      getProjectRuntime: () => Effect.succeed(null),
      startBlocker: () => Effect.undefined,
      reportExecExit: () => Effect.void,
      reportWorktreeChange: () => Effect.void,
      checkRuntime: () => Effect.succeed({ status: { _tag: "NotConfigured" } }),
      detectRuntime: () => Effect.succeed({ _tag: "NoMatch" }),
      reportMissing: ({ projectId, resolution }) =>
        Effect.fail(runtimeMissingError(projectId, resolution)),
      refresh: Effect.void,
      forwardPort: () => Effect.void,
      knownTargets: Effect.succeed([]),
      publishedPorts: Effect.succeed([]),
      forwardedPorts: Effect.succeed([]),
      resolveDropPaths: ({ paths }) =>
        Effect.succeed(paths.map((hostPath) => ({ _tag: "Mapped", hostPath, path: hostPath }))),
      streamStates: Stream.make([]),
      ...overrides,
    }),
  );
