import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  PROJECT_RUNTIME_EXEC_FAILED_CODE,
  PROJECT_RUNTIME_MISSING_CODE,
  PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE,
  PROJECT_RUNTIME_START_FAILED_CODE,
  PROJECT_RUNTIME_START_NOT_APPROVED_CODE,
} from "./projectRuntimes.ts";

const MAX_TEXT_CHARS = 2_000;
const BoundedText = Schema.String.check(Schema.isMaxLength(MAX_TEXT_CHARS));

export const RuntimeRunState = Schema.Literals(["running", "stopped", "starting", "error"]);
export type RuntimeRunState = typeof RuntimeRunState.Type;

export const RuntimePathProblem = Schema.Struct({
  label: Schema.Literals([
    "project",
    "worktrees",
    "attachments",
    "claudeHome",
    "codexHome",
    "piSessions",
  ]),
  hostPath: Schema.String,
  runtimePath: Schema.String,
  problem: Schema.Literals(["host-missing", "missing", "not-shared"]),
});
export type RuntimePathProblem = typeof RuntimePathProblem.Type;

export const RuntimePathCheckSummary = Schema.Struct({
  status: Schema.Literals(["ok", "warning", "failed"]),
  message: Schema.optionalKey(BoundedText),
  /** Set when the check ran. Older servers omit these three. */
  checkedAt: Schema.optionalKey(IsoDateTime),
  checkedCount: Schema.optionalKey(Schema.Number),
  problems: Schema.optionalKey(Schema.Array(RuntimePathProblem)),
  mcpUnreachable: Schema.optionalKey(Schema.Struct({ url: Schema.String })),
});
export type RuntimePathCheckSummary = typeof RuntimePathCheckSummary.Type;

export const RuntimeStoppedBy = Schema.Literals(["person", "agent"]);
export type RuntimeStoppedBy = typeof RuntimeStoppedBy.Type;

export const RuntimeProjectState = Schema.Struct({
  projectId: ProjectId,
  runtimeId: TrimmedNonEmptyString,
  state: RuntimeRunState,
  source: Schema.Literals(["auto", "chosen"]),
  /** When `state` last changed. A per-check time would make every refresh push. */
  since: IsoDateTime,
  message: Schema.optionalKey(BoundedText),
  /** Set only while `state` is "starting": the start command's newest output line. */
  progress: Schema.optionalKey(BoundedText),
  pathCheck: Schema.optionalKey(RuntimePathCheckSummary),
  /** Set only while `state` is "stopped" because of an explicit Stop. */
  stoppedBy: Schema.optionalKey(RuntimeStoppedBy),
});
export type RuntimeProjectState = typeof RuntimeProjectState.Type;

const withDiagnostics = (summary: string, diagnostics: string | undefined) =>
  diagnostics ? `${summary}\n\n${diagnostics}` : summary;

export class RuntimeNotConfiguredError extends Schema.TaggedError<RuntimeNotConfiguredError>()(
  "RuntimeNotConfiguredError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return "This project runs on the host, not in a runtime.";
  }
}

export class RuntimeMissingError extends Schema.TaggedError<RuntimeMissingError>()(
  "RuntimeMissingError",
  {
    projectId: ProjectId,
    runtimeId: Schema.String,
    from: Schema.optional(Schema.Literals(["t3.json", "settings"])),
    reason: Schema.optional(
      Schema.Literals(["not-configured", "windows-host", "project-file-timeout"]),
    ),
  },
) {
  /** A getter, not a field, so the wire shape is unchanged. */
  get code(): string {
    return PROJECT_RUNTIME_MISSING_CODE;
  }

  override get message(): string {
    const fromFile = this.from === "t3.json";
    if (this.reason === "windows-host") {
      return `This project is set to run in "${this.runtimeId}"${fromFile ? " by its t3.json" : ""}, but runtimes don't work when the T3 Code server runs on Windows. Set Run in to Host.`;
    }
    if (this.reason === "project-file-timeout") {
      return "T3 Code couldn't read this project's t3.json in time, so it doesn't know where this project runs. Try again, or choose Run in for this project in Settings.";
    }
    const subject = fromFile
      ? `This project's t3.json sets Run in to "${this.runtimeId}"`
      : `This project is set to run in "${this.runtimeId}"`;
    return `${subject}, but no runtime named "${this.runtimeId}" is set up on this server. Set Run in to Host, or add a runtime named "${this.runtimeId}".`;
  }
}

export class RuntimeCommandError extends Schema.TaggedError<RuntimeCommandError>()(
  "RuntimeCommandError",
  {
    runtimeId: Schema.String,
    displayName: Schema.String,
    step: Schema.Literals(["status", "start", "stop"]),
    exitCode: Schema.NullOr(Schema.Number),
    timedOut: Schema.Boolean,
    diagnostics: Schema.optional(BoundedText),
  },
) {
  get code(): string {
    return PROJECT_RUNTIME_START_FAILED_CODE;
  }

  override get message(): string {
    const outcome = this.timedOut
      ? "timed out"
      : this.exitCode === null
        ? "did not run"
        : `exit ${this.exitCode}`;
    return withDiagnostics(
      `${this.displayName} ${this.step} failed (${outcome})`,
      this.diagnostics,
    );
  }
}

export class RuntimeStartNotApprovedError extends Schema.TaggedError<RuntimeStartNotApprovedError>()(
  "RuntimeStartNotApprovedError",
  {
    projectId: ProjectId,
    runtimeId: Schema.String,
    displayName: Schema.String,
    environmentLabel: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(
      Schema.Literals([
        "not-approved",
        "definition-changed",
        "stopped-by-person",
        "stopped-by-agent",
      ]),
    ),
  },
) {
  get code(): string {
    return PROJECT_RUNTIME_START_NOT_APPROVED_CODE;
  }

  override get message(): string {
    const subject =
      this.environmentLabel === undefined
        ? this.displayName
        : `${this.displayName} on ${this.environmentLabel}`;
    switch (this.reason) {
      case "definition-changed":
        return `${subject} is stopped, and its commands or definition files changed since a person last started it. Start it or send a message, then try again.`;
      case "stopped-by-person":
      case "stopped-by-agent":
        return `${subject} was stopped by ${this.reason === "stopped-by-person" ? "a person" : "an agent"}. T3 Code won't start it on its own until a person starts it or sends a message in this project.`;
      default:
        return `${subject} is stopped. T3 Code starts a runtime on its own only after a person starts it or sends a message in this project. Start it or send a message, then try again.`;
    }
  }
}

export class RuntimeUnavailableError extends Schema.TaggedError<RuntimeUnavailableError>()(
  "RuntimeUnavailableError",
  {
    runtimeId: Schema.String,
    displayName: Schema.String,
    exitCode: Schema.Number,
    diagnostics: Schema.optional(BoundedText),
  },
) {
  get code(): string {
    return PROJECT_RUNTIME_EXEC_FAILED_CODE;
  }

  override get message(): string {
    return withDiagnostics(
      `${this.displayName} could not run the command: the runtime itself failed (exit ${this.exitCode}). This is a runtime problem, not a command failure.`,
      this.diagnostics,
    );
  }
}

const PATH_LABEL_TEXT = {
  project: "project folder",
  worktrees: "worktrees folder",
  attachments: "attachments folder",
  claudeHome: "Claude home",
  codexHome: "Codex home",
  piSessions: "Pi sessions folder",
} as const;

const describePathProblem = (
  error: Pick<RuntimePathCheckError, "projectName" | "displayName" | "hostLabel">,
  problem: RuntimePathProblem,
): string => {
  const subject = PATH_LABEL_TEXT[problem.label];
  if (problem.problem === "host-missing") {
    return `${error.projectName} can't start in ${error.displayName}. The ${subject} doesn't exist. ${error.hostLabel}: ${problem.hostPath} doesn't exist. Fix: create the folder or correct the setting.`;
  }
  const inRuntime = problem.runtimePath === problem.hostPath ? "same path" : problem.runtimePath;
  const state =
    problem.problem === "not-shared"
      ? "exists but empty, which usually means it isn't mounted"
      : "doesn't exist";
  return `${error.projectName} can't start in ${error.displayName}. The ${subject} isn't shared with the runtime. ${error.hostLabel}: ${problem.hostPath}. In the runtime (${inRuntime}): ${state}. Fix: add a bind mount for this folder to the runtime's config and rebuild, or add a path map entry to ${error.displayName}'s runtime settings.`;
};

export class RuntimePathCheckError extends Schema.TaggedError<RuntimePathCheckError>()(
  "RuntimePathCheckError",
  {
    runtimeId: Schema.String,
    displayName: Schema.String,
    projectName: Schema.String,
    hostLabel: Schema.Literals(["Mac", "Host"]),
    problems: Schema.Array(RuntimePathProblem),
  },
) {
  get code(): string {
    return PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE;
  }

  override get message(): string {
    return this.problems.map((problem) => describePathProblem(this, problem)).join("\n\n");
  }
}

export const RuntimeError = Schema.Union([
  RuntimeNotConfiguredError,
  RuntimeMissingError,
  RuntimeCommandError,
  RuntimeStartNotApprovedError,
  RuntimeUnavailableError,
  RuntimePathCheckError,
]);
export type RuntimeError = typeof RuntimeError.Type;

export const RUNTIME_WS_METHODS = {
  runtimesStart: "runtimes.start",
  runtimesStop: "runtimes.stop",
  runtimesCancelStart: "runtimes.cancelStart",
  runtimesCheck: "runtimes.check",
  runtimesResolveDropPaths: "runtimes.resolveDropPaths",
} as const;

const RuntimeActionRpcError = Schema.Union([RuntimeError, EnvironmentAuthorizationError]);
const RuntimeActionPayload = Schema.Struct({ projectId: ProjectId });

export const WsRuntimesStartRpc = Rpc.make(RUNTIME_WS_METHODS.runtimesStart, {
  payload: RuntimeActionPayload,
  success: RuntimeProjectState,
  error: RuntimeActionRpcError,
});

export const WsRuntimesStopRpc = Rpc.make(RUNTIME_WS_METHODS.runtimesStop, {
  payload: RuntimeActionPayload,
  success: RuntimeProjectState,
  error: RuntimeActionRpcError,
});

/** Ends a start in progress. Unlike Stop, it does nothing once the runtime has finished starting. */
export const WsRuntimesCancelStartRpc = Rpc.make(RUNTIME_WS_METHODS.runtimesCancelStart, {
  payload: RuntimeActionPayload,
  success: RuntimeProjectState,
  error: RuntimeActionRpcError,
});

export const WsRuntimesCheckRpc = Rpc.make(RUNTIME_WS_METHODS.runtimesCheck, {
  payload: RuntimeActionPayload,
  success: RuntimeProjectState,
  error: RuntimeActionRpcError,
});

export const RUNTIME_DROP_PATHS_MAX = 100;
export const RUNTIME_DROP_COPY_MAX_BYTES = 1024 ** 3;

const RuntimeDropPath = Schema.String.check(
  Schema.isMaxLength(4_096),
  Schema.isPattern(/^\/(?!\/)[^\0]*$/),
);

export const RuntimeDropPathsInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  paths: Schema.Array(RuntimeDropPath).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(RUNTIME_DROP_PATHS_MAX),
  ),
});
export type RuntimeDropPathsInput = typeof RuntimeDropPathsInput.Type;

export const RuntimeDropPathResult = Schema.Union([
  Schema.TaggedStruct("Mapped", { hostPath: Schema.String, path: Schema.String }),
  Schema.TaggedStruct("Copied", { hostPath: Schema.String, path: Schema.String }),
  Schema.TaggedStruct("TooLarge", { hostPath: Schema.String }),
  Schema.TaggedStruct("Failed", { hostPath: Schema.String, message: BoundedText }),
]);
export type RuntimeDropPathResult = typeof RuntimeDropPathResult.Type;

export const WsRuntimesResolveDropPathsRpc = Rpc.make(RUNTIME_WS_METHODS.runtimesResolveDropPaths, {
  payload: RuntimeDropPathsInput,
  success: Schema.Array(RuntimeDropPathResult),
  error: RuntimeActionRpcError,
});
