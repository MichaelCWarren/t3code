import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestratorMcpHostCommandInput,
  type OrchestratorMcpHostCommandResult as HostCommandResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { TestClock } from "effect/testing";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  ProcessRunner,
  ProcessSpawnError,
  type ProcessRunInput,
  type ProcessRunOutput,
} from "../processRunner.ts";
import * as HostCommands from "./HostCommands.ts";
import { ProjectRuntimeResolver, type ProjectRuntimeResolution } from "./ProjectRuntimeResolver.ts";
import { RuntimeStartApprovals } from "./RuntimeStartApprovals.ts";

const threadId = ThreadId.make("thread:host-command");
const projectId = ProjectId.make("project:host-command");
const runId = RunId.make("run:host-command");
const providerInstanceId = ProviderInstanceId.make("codex");
const workspaceRoot = "/work/app";
const worktreePath = "/work/app-worktree";

const scopeWith = (subagent = false): McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:host-command"),
  requestNamespace: "provider:host-command",
  thread: {
    threadId,
    providerSessionId: "provider:host-command",
    providerInstanceId,
    ...(subagent ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

type Card = Record<string, unknown> & {
  id: string;
  type: "host_command";
  hostCommandStatus: string;
};

interface ScriptedOutput {
  readonly code?: number | null;
  readonly timedOut?: boolean;
  readonly tail?: string;
}

type ScriptedRun =
  | { readonly kind: "output"; readonly output: ScriptedOutput }
  | { readonly kind: "error"; readonly error: ProcessSpawnError }
  | { readonly kind: "never" };

const runtimeConfig = {
  displayName: "Dev container",
  hostCommands: {
    release: {
      label: "Release build",
      args: ["scripts/release.sh", "{threadId}"],
    },
  },
};

interface Options {
  readonly resolution?: ProjectRuntimeResolution;
  readonly approval?: "approved" | "changed" | "missing";
  /** Holds the first `running` record until this completes. */
  readonly runningRecordGate?: Deferred.Deferred<void>;
  readonly projectExists?: boolean;
  readonly activeRun?: boolean;
  readonly worktree?: string | null;
  readonly script?: ScriptedRun;
  readonly existingPaths?: ReadonlyArray<string>;
}

const harness = (options: Options = {}) => {
  const cards = new Map<string, Card>();
  const dispatched: Array<Record<string, unknown>> = [];
  const runnerInputs: Array<ProcessRunInput> = [];
  const state = {
    runStatus: "running" as string,
    rootNodeId: "node:1" as string,
    interrupted: false,
  };
  const started = Deferred.makeUnsafe<void>();
  const runningRecordReached = Deferred.makeUnsafe<void>();
  let gatedRunningRecord = false;
  const script: ScriptedRun = options.script ?? {
    kind: "output",
    output: { code: 0, timedOut: false },
  };
  const worktree = options.worktree === undefined ? worktreePath : options.worktree;
  const existing = new Set(options.existingPaths ?? [workspaceRoot, worktreePath]);

  const threadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadRecords: () =>
      Effect.succeed({
        thread: { projectId, worktreePath: worktree },
        runs:
          options.activeRun === false
            ? []
            : [
                {
                  id: runId,
                  status: state.runStatus,
                  ordinal: 1,
                  rootNodeId: state.rootNodeId,
                  providerInstanceId,
                },
              ],
        turnItems: [...cards.values()],
      }) as never,
    dispatch: ((command: Record<string, unknown>) =>
      Effect.gen(function* () {
        const status = command.hostCommandStatus as string;
        if (status === "running" && options.runningRecordGate && !gatedRunningRecord) {
          gatedRunningRecord = true;
          yield* Deferred.succeed(runningRecordReached, undefined);
          yield* Deferred.await(options.runningRecordGate);
        }
        dispatched.push(command);
        const id = command.turnItemId as string;
        const card = cards.get(id);
        if (card === undefined) {
          if (status === "running") {
            cards.set(id, { ...command, id, type: "host_command" } as Card);
          }
        } else if (card.hostCommandStatus === "running") {
          cards.set(id, { ...card, ...command, id, type: "host_command" } as Card);
        }
        return {} as never;
      })) as never,
  });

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

  const resolution: ProjectRuntimeResolution =
    options.resolution ??
    ({
      kind: "runtime",
      source: "chosen",
      from: "settings",
      runtimeId: "dev",
      runtime: runtimeConfig,
    } as never);

  const layer = HostCommands.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        threadManagement,
        runner,
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeed(
              options.projectExists === false
                ? Option.none()
                : Option.some({ workspaceRoot } as never),
            ),
        }),
        Layer.mock(ProjectRuntimeResolver)({ resolve: () => Effect.succeed(resolution) }),
        Layer.mock(RuntimeStartApprovals)({
          approval: () => Effect.succeed(options.approval ?? "missing"),
        }),
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.makeNoop({ exists: (path) => Effect.succeed(existing.has(path)) }),
        ),
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size).fill(7)),
        ),
      ),
    ),
  );

  const withService = <A, E>(
    use: (
      run: (
        input?: Partial<OrchestratorMcpHostCommandInput>,
        scope?: McpInvocationScope,
      ) => Effect.Effect<HostCommandResult, OrchestratorMcpFailure>,
    ) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const service = yield* HostCommands.HostCommands;
      return yield* use((input = {}, scope = scopeWith()) =>
        service.run(scope, { name: "release", ...input }),
      );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(HostProcess.Environment, {
        PATH: "/bin",
        ELECTRON_RUN_AS_NODE: "1",
      }),
    );
  const run = (input?: Partial<OrchestratorMcpHostCommandInput>, scope?: McpInvocationScope) =>
    withService((run) => run(input, scope));

  return {
    run,
    withService,
    cards,
    dispatched,
    runnerInputs,
    state,
    started,
    runningRecordReached,
  };
};

const detectedRuntime: ProjectRuntimeResolution = {
  kind: "runtime",
  source: "auto",
  runtimeId: "dev" as never,
  runtime: runtimeConfig as never,
};

const refusals: ReadonlyArray<{
  readonly name: string;
  readonly options: Options;
  readonly text: string;
  readonly code?: OrchestratorMcpFailure["code"];
}> = [
  {
    name: "a detected runtime no person has approved",
    options: { resolution: detectedRuntime, approval: "missing" },
    text: "start it or send a message in this project",
    code: "capability_denied",
  },
  {
    name: "a runtime t3.json picked whose definition changed since its approval",
    options: {
      resolution: { ...detectedRuntime, source: "chosen", from: "t3.json" },
      approval: "changed",
    },
    text: "the project's settings",
    code: "capability_denied",
  },
  {
    name: "a project that runs on the host",
    options: { resolution: { kind: "host", source: "chosen" } },
    text: "runs on the host",
  },
  {
    name: "a missing runtime",
    options: {
      resolution: {
        kind: "missing",
        runtimeId: "gone",
        from: "settings",
        reason: "not-configured",
      },
    },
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

it.effect.each(refusals)("$name is refused without recording or running anything", (testCase) => {
  const h = harness(testCase.options);
  return Effect.gen(function* () {
    const error = yield* h.run({ name: "nope" }).pipe(Effect.flip);
    expect(error).toBeInstanceOf(OrchestratorMcpFailure);
    expect(error).toMatchObject({
      code: testCase.code ?? "invalid_request",
      message: expect.stringContaining(testCase.text),
    });
    expect(h.dispatched).toEqual([]);
    expect(h.runnerInputs).toEqual([]);
  });
});

it.effect("an active run owned by this session is required", () => {
  const h = harness({ activeRun: false });
  return Effect.gen(function* () {
    const error = yield* h.run().pipe(Effect.flip);
    expect(error).toMatchObject({ code: "parent_not_active" });
    expect(h.dispatched).toEqual([]);
  });
});

it.effect("a subagent is refused before anything runs", () => {
  const h = harness();
  return Effect.gen(function* () {
    const error = yield* h.run({}, scopeWith(true)).pipe(Effect.flip);
    expect(error).toMatchObject({ code: "capability_denied" });
    expect(h.runnerInputs).toEqual([]);
    expect(h.dispatched).toEqual([]);
  });
});

it.effect("runs in the worktree and records running then completed", () => {
  const h = harness({
    script: { kind: "output", output: { code: 0, tail: "built\n" } },
  });
  return Effect.gen(function* () {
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
        cwd: worktreePath,
      });
    }
    const [input] = h.runnerInputs;
    expect(input).toMatchObject({
      command: "scripts/release.sh",
      args: [threadId],
      cwd: worktreePath,
      extendEnv: false,
      env: { PATH: "/bin", T3CODE_PROJECT_ROOT: workspaceRoot, T3CODE_WORKTREE_PATH: worktreePath },
    });
    expect(input?.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
  });
});

it.effect("a detected runtime a person approved runs its host command", () => {
  const h = harness({ resolution: detectedRuntime, approval: "approved" });
  return Effect.gen(function* () {
    const result = yield* h.run();
    expect(result).toMatchObject({ status: "completed" });
    expect(h.runnerInputs).toHaveLength(1);
  });
});

it.effect("runs in the project root when the thread has no worktree", () => {
  const h = harness({ worktree: null });
  return Effect.gen(function* () {
    yield* h.run();
    expect(h.runnerInputs[0]?.cwd).toBe(workspaceRoot);
    expect(h.runnerInputs[0]?.env).not.toHaveProperty("T3CODE_WORKTREE_PATH");
  });
});

it.effect("a non-zero exit records failed with its exit code and tail", () => {
  const h = harness({ script: { kind: "output", output: { code: 2, tail: "boom" } } });
  return Effect.gen(function* () {
    const result = yield* h.run();
    expect(result).toMatchObject({ status: "failed", exitCode: 2, outputTail: "boom" });
    expect(h.dispatched.at(-1)).toMatchObject({
      hostCommandStatus: "failed",
      exitCode: 2,
      outputTail: "boom",
    });
  });
});

it.effect("a timeout returns failed with timedOut", () => {
  const h = harness({
    script: { kind: "output", output: { code: null, timedOut: true, tail: "slow" } },
  });
  return Effect.gen(function* () {
    const result = yield* h.run();
    expect(result).toMatchObject({
      status: "failed",
      exitCode: null,
      timedOut: true,
      outputTail: "slow",
    });
  });
});

it.effect("a command that cannot be found carries its reason on the card and in the result", () => {
  const h = harness({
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
  });
  return Effect.gen(function* () {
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
  });
});

it.effect("a spawn failure other than a missing command keeps its reason", () => {
  const h = harness({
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
  });
  return Effect.gen(function* () {
    const result = yield* h.run();
    expect(result).toMatchObject({
      status: "failed",
      outputTail: "scripts/release.sh: spawn scripts/release.sh EACCES",
    });
  });
});

it.effect("a missing working folder fails without running and says so", () => {
  const h = harness({ existingPaths: [workspaceRoot] });
  return Effect.gen(function* () {
    const result = yield* h.run();
    const text = `Working folder not found: ${worktreePath}`;
    expect(h.runnerInputs).toEqual([]);
    expect(h.dispatched.at(-1)).toMatchObject({ hostCommandStatus: "failed", outputTail: text });
    expect(result).toMatchObject({ status: "failed", exitCode: null, outputTail: text });
  });
});

it.effect("a steer that cancels the card stops the command without another record", () => {
  const h = harness({ script: { kind: "never" } });
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(h.run());
    yield* Deferred.await(h.started);
    for (const card of h.cards.values()) card.hostCommandStatus = "cancelled";
    const recordsBefore = h.dispatched.length;
    yield* TestClock.adjust("500 millis");
    const result = yield* Fiber.join(fiber);
    expect(result).toMatchObject({ status: "cancelled" });
    expect(h.state.interrupted).toBe(true);
    expect(h.dispatched).toHaveLength(recordsBefore);
  });
});

it.effect("a run that ended while the card is running cancels the card and the command", () => {
  const h = harness({ script: { kind: "never" } });
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(h.run());
    yield* Deferred.await(h.started);
    h.state.runStatus = "completed";
    yield* TestClock.adjust("500 millis");
    const result = yield* Fiber.join(fiber);
    expect(result).toMatchObject({ status: "cancelled" });
    expect(h.state.interrupted).toBe(true);
    expect(h.dispatched.at(-1)).toMatchObject({ hostCommandStatus: "cancelled" });
  });
});

it.effect("interrupting the call cancels the card and kills the command", () => {
  const h = harness({ script: { kind: "never" } });
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(h.run());
    yield* Deferred.await(h.started);
    yield* Fiber.interrupt(fiber);
    expect(h.state.interrupted).toBe(true);
    expect([...h.cards.values()].map((card) => card.hostCommandStatus)).toEqual(["cancelled"]);
  });
});

it.effect("a repeated clientRequestId returns the recorded result without running again", () => {
  const h = harness({ script: { kind: "output", output: { code: 0, tail: "once" } } });
  return Effect.gen(function* () {
    const first = yield* h.run({ clientRequestId: "retry-1" });
    const second = yield* h.run({ clientRequestId: "retry-1" });
    expect(second).toEqual(first);
    expect(second).toMatchObject({ status: "completed", outputTail: "once" });
    expect(h.runnerInputs).toHaveLength(1);
  });
});

it.effect("a second call with the same clientRequestId while the first records is refused", () => {
  const gate = Deferred.makeUnsafe<void>();
  const h = harness({ runningRecordGate: gate });
  return h.withService((run) =>
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(run({ clientRequestId: "same" }));
      yield* Deferred.await(h.runningRecordReached);
      const error = yield* run({ clientRequestId: "same" }).pipe(Effect.flip);
      expect(error).toMatchObject({ message: expect.stringContaining("already running") });
      yield* Deferred.succeed(gate, undefined);
      expect(yield* Fiber.join(first)).toMatchObject({ status: "completed" });
      expect(h.runnerInputs).toHaveLength(1);
    }),
  );
});
