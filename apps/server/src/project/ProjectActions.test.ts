import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpProjectActionInput } from "@t3tools/contracts/orchestratorMcp";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { isHostTerminalId } from "@t3tools/shared/terminalLabels";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Kit from "../projectRuntimes/ProjectRuntimes.testkit.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ProjectActions from "./ProjectActions.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";

const threadId = ThreadId.make("thread:actions");
const projectId = ProjectId.make("project:actions");

const action = (id: string, extra: Partial<ProjectScript> = {}): ProjectScript => ({
  id,
  name: id.toUpperCase(),
  command: `run ${id}`,
  icon: "play",
  runOnWorktreeCreate: false,
  ...extra,
});

interface Options {
  /** Chosen in settings, only detected from the project's files, or no runtime at all. */
  readonly placement?: "runtime" | "detected" | "host";
  readonly hostThread?: boolean;
  /** The runtime runs agents but leaves terminals on the host. */
  readonly hostTerminals?: boolean;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
  readonly subagent?: boolean;
  /** The terminal never opens, as while a runtime starts. */
  readonly neverOpens?: boolean;
}

interface Run {
  readonly input: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput;
  readonly end: (exitCode: number | null) => Effect.Effect<void>;
}

/** The real access rules and run bookkeeping over a runner and terminals that start nothing. */
const withActions = <A, E>(
  options: Options,
  use: (harness: {
    readonly perform: (
      input: OrchestratorMcpProjectActionInput,
    ) => ReturnType<ProjectActions.ProjectActions["Service"]["perform"]>;
    readonly runs: ReadonlyArray<Run>;
    readonly closed: ReadonlyArray<string | undefined>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const folders = yield* Kit.makeFolders;
    const placement = options.placement ?? "runtime";
    if (placement === "detected") {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(path.join(folders.workspaceRoot, ".devcontainer"));
    }
    const world = Kit.layer({
      settings: {
        runtimes: {
          [Kit.RUNTIME_ID]: Kit.devRuntime(
            options.hostTerminals ? { routes: { terminal: false } } : {},
          ),
        },
        projectSettingsOverrides: {
          [projectId]: {
            defaultProjectScripts: [action("dev"), action("sign", { runOnHost: true })],
            ...(placement === "detected"
              ? {}
              : { runIn: placement === "host" ? "host" : Kit.RUNTIME_ID }),
          },
        },
      },
      home: folders.home,
    });
    const runs: Array<Run> = [];
    const closed: Array<string | undefined> = [];
    const runner = Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: (input) =>
        Effect.gen(function* () {
          if (options.neverOpens) return yield* Effect.never;
          const done = Deferred.makeUnsafe<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>();
          runs.push({
            input,
            end: (exitCode) =>
              Deferred.succeed(done, { exitCode, durationMs: 1 }).pipe(Effect.asVoid),
          });
          const { script, terminalId } = input.action!;
          return {
            status: "started" as const,
            scriptId: script.id,
            scriptName: script.name,
            scriptCommand: script.command,
            terminalId,
            cwd: input.worktreePath,
            async: true,
            completion: Deferred.await(done),
          };
        }),
    });
    const terminals = Layer.effect(
      TerminalManager.TerminalManager,
      TerminalManager.makeWithOptions({
        logsDir: folders.home,
        ptyAdapter: { spawn: () => Effect.die("the runner opens no terminal here") },
      }).pipe(
        Effect.map((manager) =>
          TerminalManager.TerminalManager.of({
            ...manager,
            close: ({ terminalId }) =>
              Effect.suspend(() => {
                closed.push(terminalId);
                return Effect.forEach(
                  runs.filter((run) => run.input.action?.terminalId === terminalId),
                  (run) => run.end(null),
                  { discard: true },
                );
              }),
          }),
        ),
      ),
    ).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(NodeServices.layer));
    const scope: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:actions"),
      requestNamespace: "provider:actions",
      thread: {
        threadId,
        providerSessionId: "provider:actions",
        providerInstanceId: Kit.providerInstanceId,
        ...(options.subagent ? { subagent: true } : {}),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    };
    return yield* Effect.gen(function* () {
      yield* Kit.createProject({ projectId, workspaceRoot: folders.workspaceRoot });
      yield* Kit.createThread({
        threadId,
        projectId,
        runtimeMode: options.runtimeMode ?? "auto",
        ...(options.interactionMode === undefined
          ? {}
          : { interactionMode: options.interactionMode }),
        ...(options.hostThread ? { runIn: "host" as const } : {}),
        ...(options.linkOrigin === undefined ? {} : { linkOrigin: options.linkOrigin }),
      });
      const service = yield* ProjectActions.ProjectActions;
      return yield* use({
        perform: (input) =>
          service.perform(scope, { timeoutMs: 1, ...input }).pipe(TestClock.withLive),
        runs,
        closed,
      });
    }).pipe(
      Effect.provide(
        ProjectActions.layer.pipe(
          Layer.provide(Layer.merge(runner, terminals)),
          Layer.provideMerge(world),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const access: ReadonlyArray<{
  readonly name: string;
  readonly options: Options;
  readonly id: string;
  /** Where the action runs, or part of the refusal. */
  readonly expected: "thread's place" | "host" | { readonly refused: string };
}> = [
  {
    name: "a runtime thread runs an action in the runtime in any mode",
    options: { runtimeMode: "approval-required" },
    id: "dev",
    expected: "thread's place",
  },
  {
    name: "a runtime thread runs the user's host action on the host in any mode",
    options: { runtimeMode: "approval-required" },
    id: "sign",
    expected: "host",
  },
  {
    name: "a runtime the project's files picked does not reach the host unapproved",
    options: { placement: "detected" },
    id: "sign",
    expected: { refused: "no person has approved it" },
  },
  {
    name: "a host thread below full access waits for a person",
    options: { hostThread: true },
    id: "dev",
    expected: { refused: "below Full access" },
  },
  {
    name: "a host project below full access waits for a person",
    options: { placement: "host" },
    id: "dev",
    expected: { refused: "below Full access" },
  },
  {
    name: "a runtime that leaves terminals on the host waits for a person below full access",
    options: { hostTerminals: true },
    id: "dev",
    expected: { refused: "below Full access" },
  },
  {
    name: "a runtime that leaves terminals on the host still runs the user's host action",
    options: { hostTerminals: true },
    id: "sign",
    expected: "host",
  },
  {
    name: "a runtime that leaves terminals on the host needs approval in full access",
    options: { hostTerminals: true, placement: "detected", runtimeMode: "full-access" },
    id: "dev",
    expected: { refused: "no person has approved it" },
  },
  {
    name: "a full-access host thread in plan mode is told why it is refused",
    options: { hostThread: true, runtimeMode: "full-access", interactionMode: "plan" },
    id: "dev",
    expected: { refused: "in plan mode" },
  },
  {
    name: "a full-access host thread runs an action",
    options: { hostThread: true, runtimeMode: "full-access" },
    id: "dev",
    expected: "thread's place",
  },
  {
    name: "work a fenced link started runs none",
    options: {
      linkOrigin: {
        sessionId: AuthSessionId.make("session:laptop"),
        label: "Laptop",
        access: "auto",
      },
    },
    id: "dev",
    expected: { refused: "linked environment" },
  },
  {
    name: "a delegated task runs none",
    options: { subagent: true },
    id: "dev",
    expected: { refused: "delegated task" },
  },
  {
    name: "an unknown id lists the saved actions",
    options: {},
    id: "Dev server",
    expected: { refused: "dev (DEV), sign (SIGN)" },
  },
];

it.effect.each(access)("$name", ({ options, id, expected }) =>
  withActions(options, ({ perform, runs }) =>
    Effect.gen(function* () {
      if (typeof expected === "object") {
        const error = yield* perform({ action: "run", id }).pipe(Effect.flip);
        expect(error.message).toContain(expected.refused);
        expect(runs).toEqual([]);
        return;
      }
      const result = yield* perform({ action: "run", id });
      expect(result).toMatchObject({ status: "running", exitCode: null });
      expect(runs.map((run) => run.input.action?.script.id)).toEqual([id]);
      expect(isHostTerminalId(result.terminalId)).toBe(expected === "host");
    }),
  ),
);

it.effect("a run outlives its call, is not started twice, and can be read and stopped", () =>
  withActions({}, ({ perform, runs }) =>
    Effect.gen(function* () {
      const first = yield* perform({ action: "run", id: "dev" });
      yield* runs[0]!.input.observeCompletion!.onOutputLine!("ready on 5173");
      expect(yield* perform({ action: "run", id: "dev" })).toMatchObject({
        status: "running",
        terminalId: first.terminalId,
        outputTail: "ready on 5173",
        note: expect.stringContaining("already running"),
      });
      expect(runs).toHaveLength(1);

      expect(yield* perform({ action: "stop", id: "dev" })).toMatchObject({
        status: "stopped",
        exitCode: null,
        outputTail: "ready on 5173",
      });

      const second = yield* perform({ action: "run", id: "dev" });
      expect(second).toMatchObject({ status: "running", outputTail: "" });
      yield* runs[1]!.end(2);
      expect(yield* perform({ action: "read", id: "dev", timeoutMs: 5_000 })).toMatchObject({
        status: "failed",
        exitCode: 2,
      });
    }),
  ),
);

it.effect("stop ends a run whose terminal is still opening", () =>
  withActions({ neverOpens: true }, ({ perform }) =>
    Effect.gen(function* () {
      expect(yield* perform({ action: "run", id: "dev" })).toMatchObject({ status: "running" });
      expect(yield* perform({ action: "stop", id: "dev" })).toMatchObject({ status: "stopped" });
      expect(yield* perform({ action: "read", id: "dev" })).toMatchObject({ status: "stopped" });
    }),
  ),
);

it.effect("stop closes the terminal of a command that ended and left something running", () =>
  withActions({}, ({ perform, runs, closed }) =>
    Effect.gen(function* () {
      yield* perform({ action: "run", id: "dev" });
      yield* runs[0]!.end(0);
      const stopped = yield* perform({ action: "stop", id: "dev" });
      expect(stopped).toMatchObject({ status: "completed", exitCode: 0 });
      expect(closed).toEqual([stopped.terminalId]);
    }),
  ),
);

it.effect("keeps the end of a long output within its limit", () =>
  withActions({}, ({ perform, runs }) =>
    Effect.gen(function* () {
      yield* perform({ action: "run", id: "dev" });
      for (let line = 0; line < 200; line++) {
        yield* runs[0]!.input.observeCompletion!.onOutputLine!(`${line} ${"x".repeat(100)}`);
      }
      const read = yield* perform({ action: "read", id: "dev" });
      expect(read.outputTruncated).toBe(true);
      expect(Buffer.byteLength(read.outputTail)).toBeLessThanOrEqual(8_192);
      expect(read.outputTail).toContain("199 x");
    }),
  ),
);
