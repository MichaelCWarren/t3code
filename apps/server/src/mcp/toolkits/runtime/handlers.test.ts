import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeStartNotApprovedError,
  type RuntimeMode,
  type RuntimeStoppedBy,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostCommands from "../../../projectRuntimes/HostCommands.ts";
import * as RuntimeService from "../../../projectRuntimes/RuntimeService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as RuntimeHandlers from "./handlers.ts";
import { RuntimeToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:runtime-tools");
const threadId = ThreadId.make("thread:runtime-tools");
const projectId = ProjectId.make("project:runtime-tools");

type Caller =
  | { readonly kind: "read-only client" }
  | { readonly kind: "thread"; readonly runtimeMode: RuntimeMode };

interface Recorded {
  readonly reads: Array<ProjectId>;
  readonly starts: Array<ProjectId>;
  readonly stops: Array<{ readonly projectId: ProjectId; readonly by: RuntimeStoppedBy }>;
  readonly hostCommands: Array<string>;
}

const newRecorded = (): Recorded => ({ reads: [], starts: [], stops: [], hostCommands: [] });

const stoppedState = (id: ProjectId) =>
  ({
    projectId: id,
    runtimeId: "dev",
    state: "stopped",
    source: "chosen",
    since: "2026-01-01T00:00:00.000Z",
    stoppedBy: "agent",
  }) as const;

const layerFor = (
  caller: Caller,
  checks: Array<ProjectId>,
  options: {
    readonly runtimes?: boolean;
    readonly recorded?: Recorded;
    readonly startFails?: boolean;
  } = {},
) =>
  McpToolAccess.HandlersLayer.layer(RuntimeHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:runtime-tools",
          ...(options.runtimes === undefined ? {} : { runtimes: options.runtimes }),
          ...(caller.kind === "thread"
            ? {
                thread: {
                  threadId,
                  providerSessionId: "provider:runtime-tools",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
                client: undefined,
              }
            : {
                thread: undefined,
                client: { sessionId: "session", label: "Reader", access: "read-only" as const },
              }),
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed(
              liveThreadShell(threadId, {
                runtimeMode: caller.kind === "thread" ? caller.runtimeMode : "full-access",
              }),
            ),
        }),
        Layer.mock(HostCommands.HostCommands)({
          run: (_scope, input) =>
            Effect.sync(() => options.recorded?.hostCommands.push(input.name)).pipe(
              Effect.as({
                status: "completed" as const,
                exitCode: 0,
                timedOut: false,
                outputTail: "",
                outputTruncated: false,
              }),
            ),
        }),
        Layer.mock(RuntimeService.RuntimeService)({
          getProjectRuntime: (id) =>
            Effect.sync(() => options.recorded?.reads.push(id)).pipe(
              Effect.as({
                resolution: { kind: "host", source: "chosen" },
                state: undefined,
                projectRoot: "/tmp/app",
              }),
            ),
          start: (id) =>
            Effect.sync(() => options.recorded?.starts.push(id)).pipe(
              Effect.andThen(
                options.startFails === true
                  ? Effect.fail(
                      new RuntimeStartNotApprovedError({
                        projectId: id,
                        runtimeId: "dev",
                        displayName: "Dev",
                        reason: "not-approved",
                      }),
                    )
                  : Effect.succeed(stoppedState(id)),
              ),
            ),
          stop: (id, by) =>
            Effect.sync(() => options.recorded?.stops.push({ projectId: id, by })).pipe(
              Effect.as(stoppedState(id)),
            ),
          check: (id) =>
            Effect.sync(() => {
              checks.push(id);
              return {
                projectId: id,
                runtimeId: "dev",
                state: "running",
                source: "chosen",
                since: "2026-01-01T00:00:00.000Z",
              } as const;
            }),
        }),
      ),
    ),
  );

const read = (checkPaths: boolean | undefined) =>
  Effect.gen(function* () {
    const toolkit = yield* RuntimeToolkit;
    const result = yield* toolkit
      .handle("t3_runtime_read", {
        projectId,
        ...(checkPaths === undefined ? {} : { checkPaths }),
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    return result.at(-1)?.result;
  });

it.effect("t3_runtime_read checks paths only for callers allowed to change the environment", () =>
  Effect.gen(function* () {
    const denied: ReadonlyArray<Caller> = [
      { kind: "read-only client" },
      { kind: "thread", runtimeMode: "approval-required" },
    ];
    for (const caller of denied) {
      const checks: Array<ProjectId> = [];
      yield* Effect.gen(function* () {
        expect(yield* read(true)).toMatchObject({ code: "capability_denied" });
        expect(yield* read(undefined)).toEqual({ runtimeId: null });
      }).pipe(Effect.provide(layerFor(caller, checks)));
      expect(checks).toEqual([]);
    }

    const checks: Array<ProjectId> = [];
    yield* Effect.gen(function* () {
      expect(yield* read(true)).toMatchObject({ runtimeId: "dev", state: "running" });
    }).pipe(Effect.provide(layerFor({ kind: "thread", runtimeMode: "full-access" }, checks)));
    expect(checks).toEqual([projectId]);
  }),
);

const control = (action: "start" | "stop") =>
  Effect.gen(function* () {
    const toolkit = yield* RuntimeToolkit;
    const result = yield* toolkit
      .handle("t3_runtime_control", { projectId, action })
      .pipe(Stream.unwrap, Stream.runCollect);
    return result.at(-1)?.result;
  });

const fullAccess: Caller = { kind: "thread", runtimeMode: "full-access" };

it.effect("t3_runtime_control stop records an agent stop", () =>
  Effect.gen(function* () {
    const recorded = newRecorded();
    yield* Effect.gen(function* () {
      expect(yield* control("stop")).toMatchObject({ runtimeId: "dev", stoppedBy: "agent" });
    }).pipe(Effect.provide(layerFor(fullAccess, [], { recorded })));
    expect(recorded.stops).toEqual([{ projectId, by: "agent" }]);
  }),
);

it.effect("t3_runtime_control start reports a not-approved runtime", () =>
  Effect.gen(function* () {
    const recorded = newRecorded();
    yield* Effect.gen(function* () {
      const result = yield* control("start");
      expect(result).toMatchObject({
        code: "orchestration_error",
        message: expect.stringContaining("Dev"),
      });
    }).pipe(Effect.provide(layerFor(fullAccess, [], { recorded, startFails: true })));
    expect(recorded.starts).toEqual([projectId]);
  }),
);

it.effect("both tools refuse where no runtime is configured", () =>
  Effect.gen(function* () {
    const recorded = newRecorded();
    const checks: Array<ProjectId> = [];
    yield* Effect.gen(function* () {
      expect(yield* read(true)).toMatchObject({ code: "invalid_request" });
      expect(yield* read(undefined)).toMatchObject({ code: "invalid_request" });
      expect(yield* control("start")).toMatchObject({ code: "invalid_request" });
      expect(yield* control("stop")).toMatchObject({ code: "invalid_request" });
    }).pipe(Effect.provide(layerFor(fullAccess, checks, { runtimes: false, recorded })));
    expect(recorded).toEqual(newRecorded());
    expect(checks).toEqual([]);
  }),
);

it.effect("a call naming another environment is forwarded, not run here", () =>
  Effect.gen(function* () {
    const recorded = newRecorded();
    yield* Effect.gen(function* () {
      const toolkit = yield* RuntimeToolkit;
      const result = yield* toolkit
        .handle("t3_runtime_read", {
          projectId,
          environmentId: EnvironmentId.make("environment:elsewhere"),
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(result.at(-1)?.result).toMatchObject({
        message: expect.stringContaining("cannot reach linked environments"),
      });
    }).pipe(Effect.provide(layerFor(fullAccess, [], { recorded })));
    expect(recorded.reads).toEqual([]);
  }),
);

const hostCommand = Effect.gen(function* () {
  const toolkit = yield* RuntimeToolkit;
  const result = yield* toolkit
    .handle("t3_host_command", { name: "release" })
    .pipe(Stream.unwrap, Stream.runCollect);
  return result.at(-1)?.result;
});

it.effect("t3_host_command refuses a read-only client without running anything", () =>
  Effect.gen(function* () {
    const recorded = newRecorded();
    yield* Effect.gen(function* () {
      expect(yield* hostCommand).toMatchObject({ code: "thread_credential_required" });
    }).pipe(Effect.provide(layerFor({ kind: "read-only client" }, [], { recorded })));
    expect(recorded.hostCommands).toEqual([]);
  }),
);

it.effect("t3_host_command is open to a thread that needs approval for other changes", () =>
  Effect.gen(function* () {
    const recorded = newRecorded();
    yield* Effect.gen(function* () {
      expect(yield* hostCommand).toMatchObject({ status: "completed" });
    }).pipe(
      Effect.provide(
        layerFor({ kind: "thread", runtimeMode: "approval-required" }, [], { recorded }),
      ),
    );
    expect(recorded.hostCommands).toEqual(["release"]);
  }),
);
