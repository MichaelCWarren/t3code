import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpHostCommandInput,
  type OrchestratorMcpHostCommandResult as HostCommandResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  ProcessRunner,
  ProcessSpawnError,
  type ProcessRunInput,
  type ProcessRunOutput,
} from "../processRunner.ts";
import * as HostCommands from "./HostCommands.ts";
import * as Kit from "./ProjectRuntimes.testkit.ts";

const threadId = ThreadId.make("thread:host-command");
const projectId = ProjectId.make("project:host-command");

const scopeWith = (subagent = false): McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:host-command"),
  requestNamespace: "provider:host-command",
  thread: {
    threadId,
    providerSessionId: "provider:host-command",
    providerInstanceId: Kit.providerInstanceId,
    ...(subagent ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

type HostCommandRecord = Extract<OrchestrationV2ServerCommand, { type: "host_command.record" }>;
type Card = Extract<OrchestrationV2TurnItem, { type: "host_command" }>;

interface ScriptedOutput {
  readonly code?: number | null;
  readonly timedOut?: boolean;
  readonly tail?: string;
}

type ScriptedRun =
  | { readonly kind: "output"; readonly output: ScriptedOutput }
  | { readonly kind: "error"; readonly error: ProcessSpawnError }
  | { readonly kind: "never" };

const runtime = Kit.devRuntime({
  displayName: "Dev container",
  hostCommands: {
    release: {
      label: "Release build",
      args: ["scripts/release.sh", "{threadId}"],
    },
  },
});

/** Where the project's runtime comes from: its settings, its t3.json, or detection. */
type RunIn = "settings" | "t3.json" | "detected" | "host" | "missing";

const runInSettings = (runIn: RunIn) => ({
  runtimes: { [Kit.RUNTIME_ID]: runtime },
  ...(runIn === "settings" || runIn === "host" || runIn === "missing"
    ? {
        projectSettingsOverrides: {
          [projectId]: {
            runIn: runIn === "settings" ? Kit.RUNTIME_ID : runIn === "host" ? "host" : "gone",
          },
        },
      }
    : {}),
});

interface Options {
  readonly runIn?: RunIn;
  readonly approval?: "approved" | "changed" | "missing";
  /** Holds the first `running` record until this completes. */
  readonly runningRecordGate?: Deferred.Deferred<void>;
  readonly projectExists?: boolean;
  readonly activeRun?: boolean;
  readonly hostThread?: boolean;
  readonly worktree?: boolean;
  readonly worktreeExists?: boolean;
  readonly script?: ScriptedRun;
}

interface Harness {
  readonly run: (
    input?: Partial<OrchestratorMcpHostCommandInput>,
    scope?: McpInvocationScope,
  ) => Effect.Effect<HostCommandResult, OrchestratorMcpFailure>;
  readonly dispatched: Array<HostCommandRecord>;
  readonly runnerInputs: Array<ProcessRunInput>;
  readonly state: { interrupted: boolean };
  readonly started: Deferred.Deferred<void>;
  readonly runningRecordReached: Deferred.Deferred<void>;
  readonly workspaceRoot: string;
  readonly worktreePath: string;
  readonly cards: Effect.Effect<ReadonlyArray<Card>>;
  /** Cancels the running card, as a user steer does. */
  readonly steer: Effect.Effect<void>;
  readonly completeRun: Effect.Effect<void>;
}

const withHarness = <A, E>(options: Options, use: (h: Harness) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folders = yield* Kit.makeFolders;
    const runIn = options.runIn ?? "settings";
    const worktree = options.worktree === false ? null : folders.worktreePath;
    if (options.worktreeExists !== false) yield* fs.makeDirectory(folders.worktreePath);
    const detectPath = path.join(folders.workspaceRoot, ".devcontainer");
    if (runIn === "detected") yield* fs.makeDirectory(detectPath);
    if (runIn === "t3.json") {
      yield* fs.writeFileString(
        path.join(folders.workspaceRoot, "t3.json"),
        JSON.stringify({ runIn: Kit.RUNTIME_ID }),
      );
    }

    const dispatched: Array<HostCommandRecord> = [];
    const runnerInputs: Array<ProcessRunInput> = [];
    const state = { interrupted: false };
    const started = Deferred.makeUnsafe<void>();
    const runningRecordReached = Deferred.makeUnsafe<void>();
    let gatedRunningRecord = false;
    const script: ScriptedRun = options.script ?? {
      kind: "output",
      output: { code: 0, timedOut: false },
    };

    const world = Kit.layer({ settings: runInSettings(runIn), home: folders.home });
    const recordingThreads = Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        return ThreadManagementService.ThreadManagementService.of({
          ...threads,
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "host_command.record") return yield* threads.dispatch(command);
              if (
                command.hostCommandStatus === "running" &&
                options.runningRecordGate &&
                !gatedRunningRecord
              ) {
                gatedRunningRecord = true;
                yield* Deferred.succeed(runningRecordReached, undefined);
                yield* Deferred.await(options.runningRecordGate);
              }
              dispatched.push(command);
              return yield* threads.dispatch(command);
            }),
        });
      }),
    ).pipe(Layer.provide(world));

    const runner = Layer.succeed(ProcessRunner, {
      run: (input: ProcessRunInput) => {
        runnerInputs.push(input);
        if (script.kind === "output") {
          input.onStdoutChunk?.(new TextEncoder().encode(script.output.tail ?? ""));
          return Effect.succeed({
            stdout: "",
            stderr: "",
            code: 0,
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
            ...script.output,
          } as unknown as ProcessRunOutput);
        }
        if (script.kind === "error") return Effect.fail(script.error);
        return Deferred.complete(started, Effect.void).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Effect.sync(() => void (state.interrupted = true))),
        );
      },
    });

    const layer = HostCommands.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          recordingThreads,
          runner,
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(7)),
          ),
        ),
      ),
      Layer.provideMerge(world),
    );

    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      if (options.projectExists !== false) {
        yield* Kit.createProject({ projectId, workspaceRoot: folders.workspaceRoot });
      }
      yield* Kit.createThread({
        threadId,
        projectId,
        worktreePath: worktree,
        ...(options.hostThread === true ? { runIn: "host" as const } : {}),
      });
      if (options.activeRun !== false) yield* Kit.startRun(threadId);
      if (options.approval !== undefined && options.approval !== "missing") {
        yield* Kit.approveRuntime({
          projectId,
          runtime,
          projectRoot: folders.workspaceRoot,
          detectPath: runIn === "detected" ? detectPath : undefined,
          stale: options.approval === "changed",
        });
      }

      const service = yield* HostCommands.HostCommands;
      const cards = orchestrator
        .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["host_command"] })
        .pipe(
          Effect.map(({ turnItems }) =>
            turnItems.filter((item): item is Card => item.type === "host_command"),
          ),
          Effect.orDie,
        );
      const steer = Effect.gen(function* () {
        const [card] = yield* cards;
        if (card?.runId == null || card.nodeId === null) {
          return yield* Effect.die("no running host command card to steer");
        }
        yield* orchestrator.dispatch({
          type: "host_command.record",
          commandId: CommandId.make(`steer:${card.id}`),
          threadId,
          runId: card.runId,
          nodeId: card.nodeId,
          turnItemId: card.id,
          commandName: card.commandName,
          label: card.title ?? card.commandName,
          args: card.args,
          cwd: card.cwd,
          hostCommandStatus: "cancelled",
        });
      }).pipe(Effect.orDie);

      return yield* use({
        run: (input = {}, scope = scopeWith()) => service.run(scope, { name: "release", ...input }),
        dispatched,
        runnerInputs,
        state,
        started,
        runningRecordReached,
        workspaceRoot: folders.workspaceRoot,
        worktreePath: folders.worktreePath,
        cards,
        steer,
        completeRun: Kit.completeRun(threadId).pipe(
          Effect.orDie,
          Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
          Effect.provideService(EventSink.EventSinkV2, yield* EventSink.EventSinkV2),
        ),
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(HostProcess.Environment, {
        PATH: "/bin",
        ELECTRON_RUN_AS_NODE: "1",
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const refusals: ReadonlyArray<{
  readonly name: string;
  readonly options: Options;
  readonly text: string;
  readonly code?: OrchestratorMcpFailure["code"];
}> = [
  {
    name: "a detected runtime no person has approved",
    options: { runIn: "detected", approval: "missing" },
    text: "start it or send a message in this project",
    code: "capability_denied",
  },
  {
    name: "a runtime t3.json picked whose definition changed since its approval",
    options: { runIn: "t3.json", approval: "changed" },
    text: "the project's settings",
    code: "capability_denied",
  },
  {
    name: "a project that runs on the host",
    options: { runIn: "host" },
    text: "runs on the host",
  },
  {
    name: "a host thread in a runtime project",
    options: { runIn: "settings", approval: "approved", hostThread: true },
    text: "runs on the host",
  },
  {
    name: "a missing runtime",
    options: { runIn: "missing" },
    text: "gone",
  },
  {
    name: "an unknown name",
    options: {},
    text: 'no host command named "nope". Configured: release.',
  },
  {
    name: "a project that no longer exists",
    options: { projectExists: false },
    text: "no longer exists",
  },
];

it.effect.each(refusals)("$name is refused without recording or running anything", (testCase) =>
  withHarness(testCase.options, (h) =>
    Effect.gen(function* () {
      const error = yield* h.run({ name: "nope" }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(OrchestratorMcpFailure);
      expect(error).toMatchObject({
        code: testCase.code ?? "invalid_request",
        message: expect.stringContaining(testCase.text),
      });
      expect(h.dispatched).toEqual([]);
      expect(h.runnerInputs).toEqual([]);
    }),
  ),
);

it.effect("an active run owned by this session is required", () =>
  withHarness({ activeRun: false }, (h) =>
    Effect.gen(function* () {
      const error = yield* h.run().pipe(Effect.flip);
      expect(error).toMatchObject({ code: "parent_not_active" });
      expect(h.dispatched).toEqual([]);
    }),
  ),
);

it.effect("a subagent is refused before anything runs", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const error = yield* h.run({}, scopeWith(true)).pipe(Effect.flip);
      expect(error).toMatchObject({ code: "capability_denied" });
      expect(h.runnerInputs).toEqual([]);
      expect(h.dispatched).toEqual([]);
    }),
  ),
);

it.effect("runs in the worktree and records running then completed", () =>
  withHarness({ script: { kind: "output", output: { code: 0, tail: "built\n" } } }, (h) =>
    Effect.gen(function* () {
      const result = yield* h.run();
      expect(result).toEqual({
        status: "completed",
        exitCode: 0,
        timedOut: false,
        outputTail: "built\n",
        outputTruncated: false,
      });
      expect(h.dispatched.map((command) => command.hostCommandStatus)).toEqual([
        "running",
        "completed",
      ]);
      for (const command of h.dispatched) {
        expect(command).toMatchObject({
          type: "host_command.record",
          commandName: "release",
          label: "Release build",
          args: ["scripts/release.sh", threadId],
          cwd: h.worktreePath,
        });
      }
      expect(yield* h.cards).toMatchObject([{ hostCommandStatus: "completed", exitCode: 0 }]);
      const [input] = h.runnerInputs;
      expect(input).toMatchObject({
        command: "scripts/release.sh",
        args: [threadId],
        cwd: h.worktreePath,
        extendEnv: false,
        env: {
          PATH: "/bin",
          T3CODE_PROJECT_ROOT: h.workspaceRoot,
          T3CODE_WORKTREE_PATH: h.worktreePath,
        },
      });
      expect(input?.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
    }),
  ),
);

it.effect("a detected runtime a person approved runs its host command", () =>
  withHarness({ runIn: "detected", approval: "approved" }, (h) =>
    Effect.gen(function* () {
      const result = yield* h.run();
      expect(result).toMatchObject({ status: "completed" });
      expect(h.runnerInputs).toHaveLength(1);
    }),
  ),
);

it.effect("runs in the project root when the thread has no worktree", () =>
  withHarness({ worktree: false }, (h) =>
    Effect.gen(function* () {
      yield* h.run();
      expect(h.runnerInputs[0]?.cwd).toBe(h.workspaceRoot);
      expect(h.runnerInputs[0]?.env).not.toHaveProperty("T3CODE_WORKTREE_PATH");
    }),
  ),
);

it.effect("a non-zero exit records failed with its exit code and tail", () =>
  withHarness({ script: { kind: "output", output: { code: 2, tail: "boom" } } }, (h) =>
    Effect.gen(function* () {
      const result = yield* h.run();
      expect(result).toMatchObject({ status: "failed", exitCode: 2, outputTail: "boom" });
      expect(h.dispatched.at(-1)).toMatchObject({
        hostCommandStatus: "failed",
        exitCode: 2,
        outputTail: "boom",
      });
    }),
  ),
);

it.effect("a timeout returns failed with timedOut", () =>
  withHarness(
    { script: { kind: "output", output: { code: null, timedOut: true, tail: "slow" } } },
    (h) =>
      Effect.gen(function* () {
        const result = yield* h.run();
        expect(result).toMatchObject({
          status: "failed",
          exitCode: null,
          timedOut: true,
          outputTail: "slow",
        });
      }),
  ),
);

it.effect("a command that cannot be found carries its reason on the card and in the result", () =>
  withHarness(
    {
      script: {
        kind: "error",
        error: new ProcessSpawnError({
          command: "scripts/fork/release.sh",
          argumentCount: 1,
          cause: PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
          }),
        }),
      },
    },
    (h) =>
      Effect.gen(function* () {
        const result = yield* h.run();
        const recorded = h.dispatched.at(-1);
        expect(recorded).toMatchObject({
          hostCommandStatus: "failed",
          outputTail: "scripts/release.sh: not found",
        });
        expect(recorded).not.toHaveProperty("exitCode");
        expect(result).toEqual({
          status: "failed",
          exitCode: null,
          timedOut: false,
          outputTail: "scripts/release.sh: not found",
          outputTruncated: false,
        });
      }),
  ),
);

it.effect("a spawn failure other than a missing command keeps its reason", () =>
  withHarness(
    {
      script: {
        kind: "error",
        error: new ProcessSpawnError({
          command: "scripts/release.sh",
          argumentCount: 1,
          cause: PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "ChildProcess",
            method: "spawn",
            cause: new Error("spawn scripts/release.sh EACCES"),
          }),
        }),
      },
    },
    (h) =>
      Effect.gen(function* () {
        const result = yield* h.run();
        expect(result).toMatchObject({
          status: "failed",
          outputTail: "scripts/release.sh: spawn scripts/release.sh EACCES",
        });
      }),
  ),
);

it.effect("a missing working folder fails without running and says so", () =>
  withHarness({ worktreeExists: false }, (h) =>
    Effect.gen(function* () {
      const result = yield* h.run();
      const text = `Working folder not found: ${h.worktreePath}`;
      expect(h.runnerInputs).toEqual([]);
      expect(h.dispatched.at(-1)).toMatchObject({ hostCommandStatus: "failed", outputTail: text });
      expect(result).toMatchObject({ status: "failed", exitCode: null, outputTail: text });
    }),
  ),
);

it.effect("a steer that cancels the card stops the command without another record", () =>
  withHarness({ script: { kind: "never" } }, (h) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(h.run());
      yield* Deferred.await(h.started);
      yield* h.steer;
      const recordsBefore = h.dispatched.length;
      yield* TestClock.adjust("500 millis");
      const result = yield* Fiber.join(fiber);
      expect(result).toMatchObject({ status: "cancelled" });
      expect(h.state.interrupted).toBe(true);
      expect(h.dispatched).toHaveLength(recordsBefore);
    }),
  ),
);

it.effect("a run that ended while the card is running cancels the card and the command", () =>
  withHarness({ script: { kind: "never" } }, (h) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(h.run());
      yield* Deferred.await(h.started);
      yield* h.completeRun;
      yield* TestClock.adjust("500 millis");
      const result = yield* Fiber.join(fiber);
      expect(result).toMatchObject({ status: "cancelled" });
      expect(h.state.interrupted).toBe(true);
      expect(h.dispatched.at(-1)).toMatchObject({ hostCommandStatus: "cancelled" });
      expect(yield* h.cards).toMatchObject([{ hostCommandStatus: "cancelled" }]);
    }),
  ),
);

it.effect("interrupting the call cancels the card and kills the command", () =>
  withHarness({ script: { kind: "never" } }, (h) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(h.run());
      yield* Deferred.await(h.started);
      yield* Fiber.interrupt(fiber);
      expect(h.state.interrupted).toBe(true);
      expect((yield* h.cards).map((card) => card.hostCommandStatus)).toEqual(["cancelled"]);
    }),
  ),
);

it.effect("a repeated clientRequestId returns the recorded result without running again", () =>
  withHarness({ script: { kind: "output", output: { code: 0, tail: "once" } } }, (h) =>
    Effect.gen(function* () {
      const first = yield* h.run({ clientRequestId: "retry-1" });
      const second = yield* h.run({ clientRequestId: "retry-1" });
      expect(second).toEqual(first);
      expect(second).toMatchObject({ status: "completed", outputTail: "once" });
      expect(h.runnerInputs).toHaveLength(1);
    }),
  ),
);

it.effect("a second call with the same clientRequestId while the first records is refused", () => {
  const gate = Deferred.makeUnsafe<void>();
  return withHarness({ runningRecordGate: gate }, (h) =>
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(h.run({ clientRequestId: "same" }));
      yield* Deferred.await(h.runningRecordReached);
      const error = yield* h.run({ clientRequestId: "same" }).pipe(Effect.flip);
      expect(error).toMatchObject({ message: expect.stringContaining("already running") });
      yield* Deferred.succeed(gate, undefined);
      expect(yield* Fiber.join(first)).toMatchObject({ status: "completed" });
      expect(h.runnerInputs).toHaveLength(1);
    }),
  );
});
