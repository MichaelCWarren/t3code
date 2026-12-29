import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectRuntimeConfig } from "@t3tools/contracts/projectRuntimes";
import type { RuntimeStoppedBy } from "@t3tools/contracts/projectRuntimeState";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import { ProcessRunner } from "../../../processRunner.ts";
import * as ProjectActions from "../../../project/ProjectActions.ts";
import * as HostCommands from "../../../projectRuntimes/HostCommands.ts";
import * as Kit from "../../../projectRuntimes/ProjectRuntimes.testkit.ts";
import * as RuntimeService from "../../../projectRuntimes/RuntimeService.ts";
import * as RuntimeStartApprovals from "../../../projectRuntimes/RuntimeStartApprovals.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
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

const runtime: ProjectRuntimeConfig = {
  displayName: "Dev",
  status: { args: ["rt-status"], runningPattern: "running" },
  start: { args: ["rt-start"] },
  stop: { args: ["rt-stop"] },
  exec: { args: ["rt-exec"] },
  hostCommands: { release: { label: "Release build", args: ["scripts/release.sh"] } },
};

/**
 * The real runtime service and host commands for one project whose runtime is chosen in its
 * settings, with what the tools ask of them recorded. `running` is the runtime's starting state;
 * a stopped runtime has no start approval.
 */
const withRuntimeTools = <A, E, R>(
  caller: Caller,
  checks: Array<ProjectId>,
  options: {
    readonly runtimes?: boolean;
    readonly recorded?: Recorded;
    readonly running?: boolean;
  },
  body: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const folders = yield* Kit.makeFolders;
    const cli = Kit.makeRuntimeCli(runtime, { running: options.running ?? true });
    const runner = ProcessRunner.of({
      run: (input) =>
        input.command === "scripts/release.sh"
          ? Effect.succeed({
              stdout: "",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            })
          : cli.run(input),
    });
    const world = Kit.layerWithRuntimeService({
      settings: {
        runtimes: { [Kit.RUNTIME_ID]: runtime },
        projectSettingsOverrides: { [projectId]: { runIn: Kit.RUNTIME_ID } },
      },
      home: folders.home,
      runner: Layer.succeed(ProcessRunner, runner),
    });
    const recordedRuntimes = Layer.effect(
      RuntimeService.RuntimeService,
      Effect.gen(function* () {
        const runtimes = yield* RuntimeService.RuntimeService;
        const record = (note: (recorded: Recorded) => void) =>
          Effect.sync(() => {
            if (options.recorded !== undefined) note(options.recorded);
          });
        return RuntimeService.RuntimeService.of({
          ...runtimes,
          getProjectRuntime: (id) =>
            record((r) => r.reads.push(id)).pipe(Effect.andThen(runtimes.getProjectRuntime(id))),
          start: (id) => record((r) => r.starts.push(id)).pipe(Effect.andThen(runtimes.start(id))),
          stop: (id, by) =>
            record((r) => r.stops.push({ projectId: id, by })).pipe(
              Effect.andThen(runtimes.stop(id, by)),
            ),
          check: (id) =>
            Effect.sync(() => checks.push(id)).pipe(Effect.andThen(runtimes.check(id))),
        });
      }),
    ).pipe(Layer.provide(world));
    const recordedHostCommands = Layer.effect(
      HostCommands.HostCommands,
      Effect.gen(function* () {
        const hostCommands = yield* HostCommands.HostCommands;
        return HostCommands.HostCommands.of({
          run: (scope, input) =>
            Effect.sync(() => options.recorded?.hostCommands.push(input.name)).pipe(
              Effect.andThen(hostCommands.run(scope, input)),
            ),
        });
      }),
    ).pipe(Layer.provide(HostCommands.layer), Layer.provide(world));
    const layer = McpToolAccess.HandlersLayer.layer(RuntimeHandlers.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          recordedRuntimes,
          recordedHostCommands,
          Layer.succeed(
            ProjectActions.ProjectActions,
            ProjectActions.ProjectActions.of({ perform: () => Effect.die("unused action") }),
          ),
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
                    providerInstanceId: Kit.providerInstanceId,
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
        ),
      ),
      Layer.provideMerge(world),
    );
    return yield* Effect.gen(function* () {
      yield* Kit.createProject({ projectId, workspaceRoot: folders.workspaceRoot });
      yield* Kit.createThread({
        threadId,
        projectId,
        runtimeMode: caller.kind === "thread" ? caller.runtimeMode : "full-access",
      });
      yield* Kit.startRun(threadId);
      return yield* body;
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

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
      yield* withRuntimeTools(
        caller,
        checks,
        {},
        Effect.gen(function* () {
          expect(yield* read(true)).toMatchObject({ code: "capability_denied" });
          expect(yield* read(undefined)).toEqual({ runtimeId: Kit.RUNTIME_ID });
        }),
      );
      expect(checks).toEqual([]);
    }

    const checks: Array<ProjectId> = [];
    yield* withRuntimeTools(
      { kind: "thread", runtimeMode: "full-access" },
      checks,
      {},
      Effect.gen(function* () {
        expect(yield* read(true)).toMatchObject({ runtimeId: "dev", state: "running" });
      }),
    );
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
    yield* withRuntimeTools(
      fullAccess,
      [],
      { recorded },
      Effect.gen(function* () {
        expect(yield* control("stop")).toMatchObject({
          runtimeId: "dev",
          state: "stopped",
          stoppedBy: "agent",
        });
        const approvals = yield* RuntimeStartApprovals.RuntimeStartApprovals;
        expect(yield* approvals.stoppedBy({ projectId, runtimeId: Kit.RUNTIME_ID })).toBe("agent");
      }),
    );
    expect(recorded.stops).toEqual([{ projectId, by: "agent" }]);
  }),
);

it.effect("t3_runtime_control start reports a not-approved runtime", () =>
  Effect.gen(function* () {
    const recorded = newRecorded();
    yield* withRuntimeTools(
      fullAccess,
      [],
      { recorded, running: false },
      Effect.gen(function* () {
        const result = yield* control("start");
        expect(result).toMatchObject({
          code: "orchestration_error",
          message: expect.stringContaining("Dev"),
        });
      }),
    );
    expect(recorded.starts).toEqual([projectId]);
  }),
);

it.effect("both tools refuse where no runtime is configured", () =>
  Effect.gen(function* () {
    const recorded = newRecorded();
    const checks: Array<ProjectId> = [];
    yield* withRuntimeTools(
      fullAccess,
      checks,
      { runtimes: false, recorded },
      Effect.gen(function* () {
        expect(yield* read(true)).toMatchObject({ code: "invalid_request" });
        expect(yield* read(undefined)).toMatchObject({ code: "invalid_request" });
        expect(yield* control("start")).toMatchObject({ code: "invalid_request" });
        expect(yield* control("stop")).toMatchObject({ code: "invalid_request" });
      }),
    );
    expect(recorded).toEqual(newRecorded());
    expect(checks).toEqual([]);
  }),
);

it.effect("a call naming another environment is forwarded, not run here", () =>
  Effect.gen(function* () {
    const recorded = newRecorded();
    yield* withRuntimeTools(
      fullAccess,
      [],
      { recorded },
      Effect.gen(function* () {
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
      }),
    );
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
    yield* withRuntimeTools(
      { kind: "read-only client" },
      [],
      { recorded },
      Effect.gen(function* () {
        expect(yield* hostCommand).toMatchObject({ code: "thread_credential_required" });
      }),
    );
    expect(recorded.hostCommands).toEqual([]);
  }),
);

it.effect("t3_host_command is open to a thread that needs approval for other changes", () =>
  Effect.gen(function* () {
    const recorded = newRecorded();
    yield* withRuntimeTools(
      { kind: "thread", runtimeMode: "approval-required" },
      [],
      { recorded },
      Effect.gen(function* () {
        expect(yield* hostCommand).toMatchObject({ status: "completed" });
      }),
    );
    expect(recorded.hostCommands).toEqual(["release"]);
  }),
);
