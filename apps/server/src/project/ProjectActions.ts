import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { HOST_COMMAND_OUTPUT_TAIL_MAX_BYTES } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  PROJECT_ACTION_DEFAULT_WAIT_MS,
  type OrchestratorMcpProjectActionInput,
  type OrchestratorMcpProjectActionResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProjectScript } from "@t3tools/contracts/project";
import { RUN_IN_HOST } from "@t3tools/contracts/projectRuntimes";
import { projectRuntimeRoutes } from "@t3tools/shared/projectRuntimes";
import { projectScriptCwd, resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { requireThreadScope, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { requireTrustedRuntime } from "../projectRuntimes/HostCommands.ts";
import * as ProjectRuntimeResolver from "../projectRuntimes/ProjectRuntimeResolver.ts";
import * as RuntimeStartApprovals from "../projectRuntimes/RuntimeStartApprovals.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { projectCommandsForAgent } from "../workspace/TaskFolders.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";

const MAX_RUNS = 256;
const STOP_WAIT_MS = 5_000;

export class ProjectActions extends Context.Service<
  ProjectActions,
  {
    /**
     * Runs one of the calling thread's saved project scripts in a terminal of that thread, or
     * reads or stops the last run. A run outlives the call that started it.
     */
    readonly perform: (
      scope: McpInvocationScope,
      input: OrchestratorMcpProjectActionInput,
    ) => Effect.Effect<OrchestratorMcpProjectActionResult, OrchestratorMcpFailure>;
  }
>()("t3/project/ProjectActions") {}

interface ActionRun {
  readonly terminalId: string;
  readonly started: Deferred.Deferred<void, OrchestratorMcpFailure>;
  readonly ended: Deferred.Deferred<void>;
  readonly lines: Array<string>;
  bytes: number;
  truncated: boolean;
  completion:
    | Pick<ProjectSetupScriptRunner.ProjectSetupScriptCompletion, "exitCode" | "error">
    | undefined;
  fiber: Fiber.Fiber<void> | undefined;
}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const unavailable = () =>
  failure("orchestration_error", "This thread's project could not be read.");

const lineBytes = (line: string) => Buffer.byteLength(line, "utf8") + 1;

const appendLine = (run: ActionRun, line: string) => {
  run.lines.push(line);
  run.bytes += lineBytes(line);
  while (run.bytes > HOST_COMMAND_OUTPUT_TAIL_MAX_BYTES) {
    run.bytes -= lineBytes(run.lines.shift()!);
    run.truncated = true;
  }
};

// Script ids hold no NUL, so a pair of ids cannot name another pair.
const runKey = (threadId: ThreadId, scriptId: string) => `${threadId}\0${scriptId}`;

const statusOf = ({ completion }: ActionRun): OrchestratorMcpProjectActionResult["status"] => {
  if (completion === undefined) return "running";
  if (completion.exitCode === 0) return "completed";
  return completion.exitCode === null && completion.error === undefined ? "stopped" : "failed";
};

const make = Effect.gen(function* () {
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* ProjectRuntimeResolver.ProjectRuntimeResolver;
  const startApprovals = yield* RuntimeStartApprovals.RuntimeStartApprovals;
  const runner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const terminals = yield* TerminalManager.TerminalManager;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;
  const runs = new Map<string, ActionRun>();

  const loadThread = Effect.fn("ProjectActions.loadThread")(function* (threadId: ThreadId) {
    const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
    if (thread === null || thread.deletedAt !== null) return yield* unavailable();
    const row = Option.getOrUndefined(
      yield* projects.get(thread.projectId).pipe(Effect.mapError(unavailable)),
    );
    if (row === undefined) return yield* unavailable();
    const { projectId: id, workspaceRoot, scripts } = row;
    return { thread, project: { id, workspaceRoot, scripts } };
  });

  const findScript = Effect.fn("ProjectActions.findScript")(function* (
    project: Effect.Success<ReturnType<typeof loadThread>>["project"],
    id: string,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.mapError(unavailable));
    const scripts = resolveProjectScripts(settings, project);
    const script = scripts.find((candidate) => candidate.id === id);
    if (script !== undefined) return script;
    return yield* failure(
      "invalid_request",
      scripts.length === 0
        ? "This project has no saved actions. The user adds them in the project's settings."
        : `This project has no action with the id "${id}". Saved: ${scripts
            .map((candidate) => `${candidate.id} (${candidate.name})`)
            .join(", ")}.`,
    );
  });

  /**
   * On the host an action follows the rule for setup scripts: below Full access an agent's own
   * commands wait for a person, so these do too. A saved host action called from a runtime is
   * the exception, as for host commands: saving it is the trust.
   */
  const requireAllowed = Effect.fn("ProjectActions.requireAllowed")(function* (
    { thread, project }: Effect.Success<ReturnType<typeof loadThread>>,
    script: ProjectScript,
  ) {
    const allowed = projectCommandsForAgent(
      thread.linkOrigin,
      thread,
      serverSettings.managedPolicy?.limits?.maxRuntimeMode,
    );
    if (allowed === "request-not-permitted") {
      return yield* failure(
        "capability_denied",
        "This work was started through a linked environment paired below full access, so it cannot run this project's actions.",
      );
    }
    const { id: projectId, workspaceRoot } = project;
    const resolution = yield* resolver.resolve({ projectId, workspaceRoot });
    const threadOnHost = thread.runIn === RUN_IN_HOST || resolution.kind === "host";
    // A runtime can leave terminals on the host while its agents run inside.
    const terminalsOnHost =
      threadOnHost ||
      (resolution.kind === "runtime" && !projectRuntimeRoutes(resolution.runtime).terminal);
    const savedForHost = script.runOnHost === true && !threadOnHost;
    if (terminalsOnHost && !savedForHost && allowed !== "permitted") {
      return yield* failure(
        "capability_denied",
        `"${script.name}" would run on the host, and this thread is ${
          thread.runtimeMode === "full-access" && thread.interactionMode === "plan"
            ? "in plan mode"
            : "below Full access"
        }. Ask the user to run it, or run the command yourself.`,
      );
    }
    if (threadOnHost) return;
    if (resolution.kind === "missing") {
      return yield* failure(
        "invalid_request",
        ProjectRuntimeResolver.runtimeMissingError(projectId, resolution).message,
      );
    }
    if (savedForHost || terminalsOnHost) {
      yield* requireTrustedRuntime(startApprovals, projectId, workspaceRoot, resolution);
    }
  });

  const execute = Effect.fn("ProjectActions.execute")(function* (
    { thread, project }: Effect.Success<ReturnType<typeof loadThread>>,
    script: ProjectScript,
    run: ActionRun,
  ) {
    const started = yield* runner
      .runForThread({
        threadId: thread.id,
        worktreePath: projectScriptCwd({
          project: { cwd: project.workspaceRoot },
          worktreePath: thread.worktreePath,
        }),
        project,
        action: { script, terminalId: run.terminalId },
        observeCompletion: { onOutputLine: (line) => Effect.sync(() => appendLine(run, line)) },
      })
      .pipe(
        Effect.tapError((error) =>
          Effect.logWarning("project action did not start", { scriptId: script.id, error }),
        ),
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            error._tag === "ProjectSetupScriptUnsupportedShellError"
              ? error.message
              : `Could not open a terminal to run "${script.name}".`,
          ),
        ),
      );
    if (started.status !== "started" || started.completion === undefined) {
      return yield* failure("orchestration_error", `"${script.name}" did not start.`);
    }
    yield* Deferred.succeed(run.started, undefined);
    run.completion = yield* started.completion;
    yield* Deferred.succeed(run.ended, undefined);
  });

  const start = Effect.fn("ProjectActions.start")(function* (callerId: ThreadId, id: string) {
    const target = yield* loadThread(callerId);
    const script = yield* findScript(target.project, id);
    yield* requireAllowed(target, script);
    const threadId = target.thread.id;
    const key = runKey(threadId, id);
    const terminalIds = (yield* terminals.listMetadata)
      .filter((terminal) => terminal.threadId === threadId)
      .map((terminal) => terminal.terminalId);
    const terminalId = nextTerminalId(
      terminalIds,
      yield* random.uuidV4(),
      script.runOnHost === true,
    );
    const previous = runs.get(key);
    if (previous !== undefined && previous.completion === undefined) {
      return {
        run: previous,
        note: "It was already running, so this call did not start it. If its output shows it has ended, `stop` it, then run it again.",
      };
    }
    const run: ActionRun = {
      terminalId,
      started: Deferred.makeUnsafe(),
      ended: Deferred.makeUnsafe(),
      lines: [],
      bytes: 0,
      truncated: false,
      completion: undefined,
      fiber: undefined,
    };
    runs.delete(key);
    runs.set(key, run);
    for (const [oldKey, old] of runs) {
      if (runs.size <= MAX_RUNS) break;
      if (old.completion !== undefined) runs.delete(oldKey);
    }
    // Forked from the call: a dev server must outlive the turn that started it.
    run.fiber = yield* (
      previous === undefined
        ? Effect.void
        : terminals.closeIdle({ threadId, terminalId: previous.terminalId })
    ).pipe(
      Effect.andThen(execute(target, script, run)),
      Effect.onError((cause) =>
        Effect.suspend(() => {
          if (runs.get(key) === run && run.completion === undefined) runs.delete(key);
          return Deferred.failCause(run.started, cause);
        }),
      ),
      Effect.ignore,
      Effect.forkIn(serviceScope),
    );
    return { run, note: undefined };
  });

  const stop = Effect.fn("ProjectActions.stop")(function* (
    threadId: ThreadId,
    id: string,
    run: ActionRun,
  ) {
    const close = terminals.close({ threadId, terminalId: run.terminalId });
    if (run.completion === undefined && !(yield* Deferred.isDone(run.started))) {
      // Opening the terminal can wait minutes for a runtime to start, so that ends in the background.
      run.completion = { exitCode: null };
      yield* Deferred.succeed(run.started, undefined);
      yield* Deferred.succeed(run.ended, undefined);
      yield* (run.fiber === undefined ? Effect.void : Fiber.interrupt(run.fiber)).pipe(
        Effect.andThen(close),
        Effect.ignore,
        Effect.forkIn(serviceScope),
      );
      return undefined;
    }
    const hadEnded = run.completion !== undefined;
    // An ended command can leave background processes in its terminal.
    yield* close.pipe(
      Effect.mapError(() => failure("orchestration_error", `Could not stop "${id}". Try again.`)),
    );
    return hadEnded ? "Its command had already ended. Its terminal is closed now." : undefined;
  });

  const report = Effect.fn("ProjectActions.report")(function* (
    run: ActionRun,
    waitMs: number,
    note?: string,
  ) {
    yield* Deferred.await(run.started).pipe(
      Effect.andThen(Deferred.await(run.ended)),
      Effect.timeoutOption(Duration.millis(waitMs)),
    );
    const error = run.completion?.error;
    return {
      status: statusOf(run),
      exitCode: run.completion?.exitCode ?? null,
      outputTail: [...run.lines, ...(error === undefined ? [] : [error])].join("\n"),
      outputTruncated: run.truncated,
      terminalId: run.terminalId,
      ...(note === undefined ? {} : { note }),
    } satisfies OrchestratorMcpProjectActionResult;
  });

  const perform: ProjectActions["Service"]["perform"] = Effect.fn("ProjectActions.perform")(
    function* (scope, input) {
      if (!scope.capabilities.has("orchestration")) {
        return yield* failure(
          "capability_denied",
          "This MCP credential does not grant orchestration capabilities.",
        );
      }
      const { thread } = yield* requireThreadScope(scope, "t3_project_action");
      if (thread.subagent === true) {
        return yield* failure(
          "capability_denied",
          "A delegated task hands its work back instead of running project actions.",
        );
      }
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.thread_id": thread.threadId,
        "project_action.operation": input.action,
      });
      const waitMs = input.timeoutMs ?? PROJECT_ACTION_DEFAULT_WAIT_MS;
      if (input.action === "run") {
        const { run, note } = yield* start(thread.threadId, input.id);
        return yield* report(run, waitMs, note);
      }
      const run = runs.get(runKey(thread.threadId, input.id));
      if (run === undefined) {
        return yield* failure(
          "invalid_request",
          `No agent has run "${input.id}" in this thread since T3 Code last started.`,
        );
      }
      if (input.action === "read") return yield* report(run, waitMs);
      return yield* report(run, STOP_WAIT_MS, yield* stop(thread.threadId, input.id, run));
    },
  );

  return ProjectActions.of({ perform });
});

export const layer = Layer.effect(ProjectActions, make);
