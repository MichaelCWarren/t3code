import { type ProjectId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  HOST_COMMAND_OUTPUT_TAIL_MAX_BYTES,
  type OrchestrationV2HostCommandStatus,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpHostCommandInput,
  type OrchestratorMcpHostCommandResult,
} from "@t3tools/contracts/orchestratorMcp";
import {
  PROJECT_RUNTIME_HOST_COMMAND_DEFAULT_TIMEOUT_SECONDS,
  RUN_IN_HOST,
} from "@t3tools/contracts/projectRuntimes";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  expandProjectRuntimeArgs,
  projectRuntimePlaceholderValues,
} from "@t3tools/shared/projectRuntimes";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { requireThreadScope, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { errorMessage, stableCommandId, stablePart } from "../mcp/OrchestratorMcpService.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ProcessRunner } from "../processRunner.ts";
import { hostExecEnvironment, runHostExec } from "./hostExec.ts";
import {
  ProjectRuntimeResolver,
  runtimeMissingError,
  type ProjectRuntimeResolution,
} from "./ProjectRuntimeResolver.ts";
import { RuntimeStartApprovals } from "./RuntimeStartApprovals.ts";

const MAX_OUTPUT_BYTES = 65_536;
const WATCH_INTERVAL_MS = 500;

export class HostCommands extends Context.Service<
  HostCommands,
  {
    readonly run: (
      scope: McpInvocationScope,
      input: OrchestratorMcpHostCommandInput,
    ) => Effect.Effect<OrchestratorMcpHostCommandResult, OrchestratorMcpFailure>;
  }
>()("t3/projectRuntimes/HostCommands") {}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const NO_HOST_COMMANDS_ON_HOST =
  "This project runs on the host, so it has no host commands. Run the command directly.";

interface RecordedResult {
  readonly exitCode?: number;
  readonly timedOut: boolean;
  readonly outputTail: string;
  readonly outputTruncated: boolean;
}

const cancelledResult = {
  status: "cancelled",
  note: "The command was stopped.",
} as const satisfies OrchestratorMcpHostCommandResult;

const alreadyRunning = () =>
  failure("invalid_request", "This command is already running; retry with a new clientRequestId.");

const spawnFailureReason = (command: string, cause: unknown) => {
  if (cause instanceof PlatformError.PlatformError && cause.reason._tag === "NotFound") {
    return `${command}: not found`;
  }
  const underlying = cause instanceof PlatformError.PlatformError ? (cause.cause ?? cause) : cause;
  return `${command}: ${underlying instanceof Error ? underlying.message : String(underlying)}`;
};

const finishedResult = (
  status: "completed" | "failed",
  result: { readonly [Key in keyof RecordedResult]?: RecordedResult[Key] | undefined },
): OrchestratorMcpHostCommandResult => ({
  status,
  exitCode: result.exitCode ?? null,
  timedOut: result.timedOut ?? false,
  outputTail: result.outputTail ?? "",
  outputTruncated: result.outputTruncated ?? false,
});

/**
 * A repo can put itself in a runtime (a detected definition or t3.json runIn), so what a person
 * saved to run on the host runs only for a runtime they chose in settings or approved.
 */
export const requireTrustedRuntime = Effect.fn("HostCommands.requireTrustedRuntime")(function* (
  startApprovals: RuntimeStartApprovals["Service"],
  projectId: ProjectId,
  workspaceRoot: string,
  resolution: Extract<ProjectRuntimeResolution, { kind: "runtime" }>,
) {
  if (resolution.source === "chosen" && resolution.from === "settings") return;
  const approval = yield* startApprovals.approval({
    projectId,
    runtimeId: resolution.runtimeId,
    runtime: resolution.runtime,
    projectRoot: workspaceRoot,
    detectPath: resolution.detectPath,
  });
  if (approval === "approved") return;
  return yield* failure(
    "capability_denied",
    `${resolution.runtime.displayName} was picked up from this project's files and no person has approved it, or its definition changed since. Ask the user to start it or send a message in this project, or to choose it as "Run in" in the project's settings, then try again.`,
  );
});

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStoreV2;
  const resolver = yield* ProjectRuntimeResolver;
  const runner = yield* ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const startApprovals = yield* RuntimeStartApprovals;
  const inFlight = new Set<TurnItemId>();

  const readState = (
    threadId: Parameters<typeof threadManagement.getThreadRecords>[0],
    runId: OrchestrationV2Run["id"],
  ) =>
    threadManagement
      .getThreadRecords(threadId, ["runs", "turnItems"], {
        runIds: [runId],
        turnItemRunId: runId,
        turnItemTypes: ["host_command"],
        messageRoles: [],
      })
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Unable to read the host command: ${errorMessage(error)}`),
        ),
      );

  const run = Effect.fn("HostCommands.run")(function* (
    scope: McpInvocationScope,
    input: OrchestratorMcpHostCommandInput,
  ): Effect.fn.Return<OrchestratorMcpHostCommandResult, OrchestratorMcpFailure> {
    if (!scope.capabilities.has("orchestration")) {
      return yield* failure(
        "capability_denied",
        "This MCP credential does not grant orchestration capabilities.",
      );
    }
    const threadScope = yield* requireThreadScope(scope, "t3_host_command");
    if (threadScope.thread.subagent === true) {
      return yield* failure(
        "capability_denied",
        "A delegated task hands its work back instead of running host commands.",
      );
    }
    const threadId = threadScope.thread.threadId;
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": threadId,
      "host_command.name": input.name,
    });
    const parent = yield* threadManagement
      .getThreadRecords(threadId, ["runs"], {
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
      })
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );
    const activeRun = ThreadManagementService.latestActiveRun(parent);
    if (
      activeRun === undefined ||
      activeRun.rootNodeId === null ||
      activeRun.providerInstanceId !== threadScope.thread.providerInstanceId
    ) {
      return yield* failure(
        "parent_not_active",
        "Running a host command requires an active run owned by this MCP provider session.",
      );
    }
    const runId = activeRun.id;
    const nodeId = activeRun.rootNodeId;

    const projectId = parent.thread.projectId;
    const project = Option.getOrUndefined(
      yield* projects
        .get(projectId)
        .pipe(Effect.mapError((error) => failure("orchestration_error", errorMessage(error)))),
    );
    if (project === undefined) {
      return yield* failure("invalid_request", "This thread's project no longer exists.");
    }
    if (parent.thread.runIn === RUN_IN_HOST) {
      return yield* failure("invalid_request", NO_HOST_COMMANDS_ON_HOST);
    }
    const workspaceRoot = project.workspaceRoot;
    const resolution = yield* resolver.resolve({ projectId, workspaceRoot });
    if (resolution.kind === "host") {
      return yield* failure("invalid_request", NO_HOST_COMMANDS_ON_HOST);
    }
    if (resolution.kind === "missing") {
      return yield* failure("invalid_request", runtimeMissingError(projectId, resolution).message);
    }
    yield* requireTrustedRuntime(startApprovals, projectId, workspaceRoot, resolution);
    const configured = resolution.runtime.hostCommands ?? {};
    const entry = Object.hasOwn(configured, input.name) ? configured[input.name] : undefined;
    if (entry === undefined) {
      const names = Object.keys(configured);
      return yield* failure(
        "invalid_request",
        names.length === 0
          ? `${resolution.runtime.displayName} has no host commands. Add them in Settings → Runtimes → Host commands.`
          : `${resolution.runtime.displayName} has no host command named "${input.name}". Configured: ${names.join(", ")}.`,
      );
    }

    const worktreePath = parent.thread.worktreePath;
    const hostCwd = worktreePath ?? workspaceRoot;
    const expanded = expandProjectRuntimeArgs(entry.args, {
      runtimeId: resolution.runtimeId,
      threadId,
      ...projectRuntimePlaceholderValues(workspaceRoot, undefined, hostCwd),
    });
    if (expanded._tag === "Missing") {
      return yield* failure(
        "invalid_request",
        `Missing value for ${expanded.placeholders.map((name) => `{${name}}`).join(", ")}`,
      );
    }
    const [command, ...args] = expanded.args;
    if (command === undefined) {
      return yield* failure("invalid_request", "The host command is empty.");
    }
    const timeoutSeconds =
      entry.timeoutSeconds ?? PROJECT_RUNTIME_HOST_COMMAND_DEFAULT_TIMEOUT_SECONDS;

    const key = `${runId}:${input.clientRequestId ?? (yield* random.uuidV4())}`;
    const turnItemId = TurnItemId.make(
      `turn-item:host-command:${stablePart(threadId)}:${stablePart(key)}`,
    );
    const claimKey = Effect.suspend(() => {
      if (inFlight.has(turnItemId)) return Effect.fail(alreadyRunning());
      inFlight.add(turnItemId);
      return Effect.void;
    });
    const releaseKey = Effect.sync(() => void inFlight.delete(turnItemId));

    const record = (hostCommandStatus: OrchestrationV2HostCommandStatus, result?: RecordedResult) =>
      threadManagement
        .dispatch({
          type: "host_command.record",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: `host-command-${hostCommandStatus}`,
          }),
          threadId,
          runId,
          nodeId,
          turnItemId,
          commandName: input.name,
          label: entry.label,
          args: expanded.args,
          cwd: hostCwd,
          hostCommandStatus,
          ...result,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Could not record the host command: ${errorMessage(error)}`,
            ),
          ),
        );
    const markCancelled = record("cancelled").pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not mark a host command cancelled", { error: error.message }),
      ),
    );

    const finish = Effect.fn("HostCommands.finish")(function* (
      status: "completed" | "failed",
      result: RecordedResult,
    ) {
      yield* record(status, result);
      return finishedResult(status, result);
    });
    const failToStart = (reason: string) =>
      finish("failed", { timedOut: false, outputTail: reason, outputTruncated: false });

    const execute = Effect.gen(function* () {
      // Node reports a missing cwd as the same spawn error as a missing command.
      const cwdExists = yield* fs.exists(hostCwd).pipe(Effect.orElseSucceed(() => false));
      if (!cwdExists) return yield* failToStart(`Working folder not found: ${hostCwd}`);
      const env = hostExecEnvironment(yield* HostProcess.Environment, {
        T3CODE_PROJECT_ROOT: workspaceRoot,
        ...(worktreePath ? { T3CODE_WORKTREE_PATH: worktreePath } : {}),
      });
      const running = runHostExec(runner, {
        command,
        args,
        cwd: hostCwd,
        env,
        timeoutSeconds,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        outputMode: "truncate",
        tailBytes: HOST_COMMAND_OUTPUT_TAIL_MAX_BYTES,
      }).pipe(Effect.result);

      // A steer that does not abort the MCP call (ACP, Cursor) still has to stop the command.
      const watcher = Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(Duration.millis(WATCH_INTERVAL_MS));
          const state = yield* readState(threadId, runId).pipe(Effect.option);
          if (Option.isNone(state)) continue;
          const item = state.value.turnItems.find((candidate) => candidate.id === turnItemId);
          const current = state.value.runs.find((candidate) => candidate.id === runId);
          if (item?.type === "host_command" && item.hostCommandStatus === "cancelled") {
            return cancelledResult;
          }
          if (
            current === undefined ||
            ThreadManagementService.isTerminalRunStatus(current.status) ||
            current.rootNodeId !== nodeId
          ) {
            yield* markCancelled;
            return cancelledResult;
          }
        }
      });

      const outcome = yield* Effect.race(running, watcher);
      if ("status" in outcome) return outcome;
      if (outcome._tag === "Failure") {
        const error = outcome.failure;
        return yield* failToStart(
          error._tag === "ProcessSpawnError"
            ? spawnFailureReason(command, error.cause)
            : error.message,
        );
      }
      const output = outcome.success;
      return yield* finish(output.code === 0 && !output.timedOut ? "completed" : "failed", {
        ...(output.code === null ? {} : { exitCode: output.code }),
        timedOut: output.timedOut,
        outputTail: output.tail,
        outputTruncated: output.tailTruncated,
      });
    });

    const runOnce = Effect.gen(function* () {
      const existing = (yield* readState(threadId, runId)).turnItems.find(
        (item) => item.id === turnItemId,
      );
      if (existing?.type === "host_command") {
        switch (existing.hostCommandStatus) {
          case "completed":
          case "failed":
            return finishedResult(existing.hostCommandStatus, existing);
          case "cancelled":
            return cancelledResult;
          case "running":
            return yield* alreadyRunning();
        }
      }
      return yield* Effect.acquireUseRelease(
        record("running"),
        () => execute,
        // The call can end without a result (aborted request, provider interrupt, a failed record),
        // and the record must not stay running then.
        (_, exit) => (Exit.isSuccess(exit) ? Effect.void : markCancelled),
      );
    });

    // Two calls with one clientRequestId can both read no record before either writes one.
    const result = yield* Effect.acquireUseRelease(
      claimKey,
      () => runOnce,
      () => releaseKey,
    );
    yield* Effect.annotateCurrentSpan({ "host_command.status": result.status });
    return result;
  });

  return HostCommands.of({ run });
});

export const layer = Layer.effect(HostCommands, make);
