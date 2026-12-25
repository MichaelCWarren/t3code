import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { RUN_IN_HOST } from "@t3tools/contracts/projectRuntimes";
import { isPosixAbsolutePath } from "@t3tools/shared/path";
import { projectRuntimeRoutes, toHostPath } from "@t3tools/shared/projectRuntimes";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RuntimeService from "./RuntimeService.ts";

const identity = (path: string) => path;

/** Maps paths an agent wrote inside its runtime to host paths; identity for host threads and any lookup failure. */
export const threadHostPathMapper = Effect.fn("threadHostPathMapper")(
  function* (threadId: ThreadId) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const runtimes = yield* RuntimeService.RuntimeService;
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || shell.runIn === RUN_IN_HOST) return identity;
    const projectRuntime = yield* runtimes.getProjectRuntime(shell.projectId);
    const resolution = projectRuntime?.resolution;
    if (resolution?.kind !== "runtime" || !projectRuntimeRoutes(resolution.runtime).agents) {
      return identity;
    }
    const { pathMap } = resolution.runtime;
    return (path: string) => (isPosixAbsolutePath(path) ? toHostPath(pathMap, path) : path);
  },
  Effect.orElseSucceed(() => identity),
);
