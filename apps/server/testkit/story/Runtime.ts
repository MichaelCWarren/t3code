import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_RUNTIME_PRESETS } from "@t3tools/contracts/projectRuntimePresets";
import { ProjectRuntimeId, type ProjectRuntimeTarget } from "@t3tools/contracts/projectRuntimes";
import { RuntimeStartNotApprovedError } from "@t3tools/contracts/projectRuntimeState";
import * as Effect from "effect/Effect";

import {
  RuntimeSessions,
  type RuntimeSessionsShape,
} from "../../src/projectRuntimes/sessions/RuntimeSessions.ts";
import { Story } from "./Story.ts";

/**
 * A project runtime for stories that stays stopped until a person starts it. Wrap the story in
 * `runtime.provide`: services read `RuntimeSessions` while the story builds them.
 */
export const makeRuntime = (initial: {
  readonly runIn: "host" | "runtime";
  readonly startedByPerson: boolean;
}) => {
  const target: ProjectRuntimeTarget = {
    projectId: ProjectId.make("project:runtime"),
    runtimeId: ProjectRuntimeId.make("dev"),
    projectRoot: "/story/runtime-project",
    runtime: PROJECT_RUNTIME_PRESETS[0]!.runtime,
  };
  let runIn = initial.runIn === "runtime" ? target : undefined;
  let startedByPerson = initial.startedByPerson;
  let starts = 0;
  const sessions: RuntimeSessionsShape = {
    ...RuntimeSessions.defaultValue(),
    target: () => Effect.succeed(runIn),
    ensureReady: ({ projectId }) =>
      startedByPerson
        ? Effect.sync(() => {
            starts += 1;
            return null;
          })
        : Effect.fail(
            new RuntimeStartNotApprovedError({
              projectId,
              runtimeId: target.runtimeId,
              displayName: target.runtime.displayName,
            }),
          ),
  };
  // Check steps run in order between the other steps, so they mark when the world changes.
  return {
    target,
    starts: () => starts,
    switchRunIn: (thread: ThreadId) =>
      Story.events(thread, () => {
        runIn = target;
      }),
    personStarts: (thread: ThreadId) =>
      Story.events(thread, () => {
        startedByPerson = true;
      }),
    provide: <A, E, R>(story: Effect.Effect<A, E, R>) =>
      Effect.provideService(story, RuntimeSessions, sessions),
  };
};
