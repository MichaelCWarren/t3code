import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectRuntimeCheckInput,
  ProjectRuntimeCheckResult,
  ProjectRuntimeDetectResult,
} from "@t3tools/contracts/projectRuntimeCheck";
import {
  RUN_IN_HOST,
  type ProjectRuntimeCommand,
  type ProjectRuntimeConfig,
  type ProjectRuntimeId,
  type ProjectRuntimeTarget,
} from "@t3tools/contracts/projectRuntimes";
import {
  RuntimeCommandError,
  RuntimeNotConfiguredError,
  RuntimePathCheckError,
  RuntimeStartNotApprovedError,
  RuntimeUnavailableError,
  type RuntimeDropPathResult,
  type RuntimeDropPathsInput,
  type RuntimeError,
  type RuntimeMissingError,
  type RuntimePathCheckSummary,
  type RuntimeProjectState,
  type RuntimeRunState,
  type RuntimeStoppedBy,
} from "@t3tools/contracts/projectRuntimeState";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  expandProjectRuntimeArgs,
  hasProjectRuntimes,
  projectRuntimePlaceholderValues,
  toRuntimePath,
  projectRuntimeById,
  projectRuntimeRoutes,
} from "@t3tools/shared/projectRuntimes";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpServer from "effect/http/HttpServer";
import * as ServerConfig from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { mcpHttpEndpoint } from "../mcp/McpSessionRegistry.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { droppedCopiesThreadDir, sweepStaleDroppedCopies } from "../attachmentStore.ts";
import { makeProgressLineReader } from "../process/progressLines.ts";
import { ProcessRunner, type ProcessRunError } from "../processRunner.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import {
  ProjectRuntimeResolver,
  runtimeMissingError,
  type ProjectRuntimeResolution,
} from "./ProjectRuntimeResolver.ts";
import { runHostExec } from "./hostExec.ts";
import { RuntimePortRelay, type RuntimePortForwardError } from "./RuntimePortRelay.ts";
import { parseProcNetTcp } from "../process/procNetTcp.ts";
import {
  buildRuntimeListenersCommand,
  isRuntimeFailureExit,
  runtimeDiagnostics,
  runtimeKey,
} from "./runtimeExec.ts";
import { dropCopyFailed, probeRuntimePaths, stageDroppedCopy } from "./runtimeDropPaths.ts";
import { tail, truncate } from "./runtimeMessages.ts";
import { RuntimeStartApprovals } from "./RuntimeStartApprovals.ts";
import { MAX_PORTS, parseRuntimePorts, type RuntimePublishedPort } from "./runtimePorts.ts";
import {
  formatMcpUnreachableWarning,
  formatWorkdirWarning,
  runRuntimePathCheck,
  runtimeHostLabel,
  type RuntimePathCheckResult,
  type RuntimePathLabel,
} from "./runtimePathCheck.ts";

const REFRESH_INTERVAL = "60 seconds";
const REFRESH_CONCURRENCY = 4;
const STATUS_TIMEOUT_SECONDS = 30;
const START_TIMEOUT_SECONDS = 600;
const STOP_TIMEOUT_SECONDS = 120;
// Long enough that a checkpoint's burst of git calls shares one status check.
const READY_TTL_MS = 5_000;
const RUNNING_PATTERN_INPUT_MAX_CHARS = 16_384;
const PORTS_TIMEOUT_SECONDS = 10;
const PORTS_CACHE_MS = 3_000;
const START_CANCELLED_MESSAGE = "The start was cancelled before it finished.";
// Sample start output because every state change resends all runtime states to all clients.
const START_PROGRESS_INTERVAL = "1 second";

type ProviderHomeLabel = "claudeHome" | "codexHome";
type InstanceHomeLabel = NonNullable<ProjectRuntimeTarget["instanceHome"]>["label"];

export type RuntimeProgressEvent =
  | { readonly _tag: "starting" }
  | { readonly _tag: "checkingPaths" };

export interface RuntimeReady {
  readonly runtimeId: ProjectRuntimeId;
  readonly runtime: ProjectRuntimeConfig;
  readonly source: "auto" | "chosen";
  readonly projectRoot: string;
  readonly runtimeProjectRoot: string;
  readonly pathCheck: RuntimePathCheckResult;
}

export class RuntimeService extends Context.Service<
  RuntimeService,
  {
    /** Null means a host project: nothing runs. */
    readonly ensureReady: (input: {
      readonly projectId: ProjectId;
      readonly extraPaths?: ReadonlyArray<{
        readonly label: InstanceHomeLabel;
        readonly hostPath: string;
      }>;
      /** A provider home left at its default: checked too, but only ever reported. */
      readonly defaultHome?: ProviderHomeLabel;
      readonly onProgress?: (event: RuntimeProgressEvent) => Effect.Effect<void>;
    }) => Effect.Effect<RuntimeReady | null, RuntimeError>;
    readonly start: (projectId: ProjectId) => Effect.Effect<RuntimeProjectState, RuntimeError>;
    readonly stop: (
      projectId: ProjectId,
      by: RuntimeStoppedBy,
    ) => Effect.Effect<RuntimeProjectState, RuntimeError>;
    /** A person's cancel of a start in progress; once the start has finished it changes nothing. */
    readonly cancelStart: (
      projectId: ProjectId,
    ) => Effect.Effect<RuntimeProjectState, RuntimeError>;
    readonly check: (projectId: ProjectId) => Effect.Effect<RuntimeProjectState, RuntimeError>;
    /** The last state seen for this runtime and project root; resolves nothing, runs no command. */
    readonly runState: (
      runtimeId: string,
      projectRoot: string,
    ) => Effect.Effect<RuntimeRunState | undefined>;
    /** Reads cached state and runs no command. */
    readonly getProjectRuntime: (projectId: ProjectId) => Effect.Effect<{
      readonly resolution: ProjectRuntimeResolution;
      readonly state: RuntimeProjectState | undefined;
      readonly projectRoot: string;
    } | null>;
    /**
     * Why an automatic start would be refused right now, from the same checks as `ensureReady`.
     * Starts nothing; a host project, a missing runtime or an unreadable approval answers undefined.
     */
    readonly startBlocker: (
      projectId: ProjectId,
    ) => Effect.Effect<"start-not-approved" | "stopped" | undefined>;
    /** Call after an exec exits so a runtime failure is never reported as a command failure. */
    readonly reportExecExit: (input: {
      readonly projectId: ProjectId;
      readonly code: number | null;
      readonly stderr: string;
      readonly markerSeen: boolean;
    }) => Effect.Effect<void, RuntimeUnavailableError>;
    /** Call when a worktree of the project is added or removed, so its folders are checked again. */
    readonly reportWorktreeChange: (projectId: ProjectId) => Effect.Effect<void>;
    /**
     * Tests a saved runtime for a project without starting it and without touching the pushed
     * state, so it may differ from the runtime the project resolves to.
     */
    readonly checkRuntime: (
      input: ProjectRuntimeCheckInput,
    ) => Effect.Effect<ProjectRuntimeCheckResult>;
    /** What Auto would pick for the project. */
    readonly detectRuntime: (projectId: ProjectId) => Effect.Effect<ProjectRuntimeDetectResult>;
    /**
     * Registers the project's missing runtime so its state shows as an error, then fails with
     * the error. Work that cannot run calls this so the state appears without waiting for a refresh.
     */
    readonly reportMissing: (input: {
      readonly projectId: ProjectId;
      readonly projectRoot: string;
      readonly resolution: Extract<ProjectRuntimeResolution, { kind: "missing" }>;
    }) => Effect.Effect<never, RuntimeMissingError>;
    readonly refresh: Effect.Effect<void>;
    /**
     * Succeeds without a forward when the project has no running runtime, or the port is published
     * on the host or not listened on in the runtime.
     */
    readonly forwardPort: (input: {
      readonly projectId: ProjectId;
      readonly port: number;
    }) => Effect.Effect<void, RuntimePortForwardError>;
    /** Every runtime target seen so far with its last known state. Resolves and runs nothing. */
    readonly knownTargets: Effect.Effect<
      ReadonlyArray<{
        readonly runtimeId: ProjectRuntimeId;
        readonly runtime: ProjectRuntimeConfig;
        readonly projectRoot: string;
        readonly projectTitle: string;
        readonly state: RuntimeRunState | undefined;
      }>
    >;
    /** Runs each running runtime's ports command; runs nothing when none is running. */
    readonly publishedPorts: Effect.Effect<
      ReadonlyArray<{
        readonly projectId: ProjectId;
        readonly runtimeId: ProjectRuntimeId;
        readonly port: number;
        readonly url?: string;
      }>
    >;
    /**
     * Reads the ports each running runtime's container listens on and forwards each to the same
     * port on this machine's loopback; returns those forwarded. Runs nothing when none is running.
     */
    readonly forwardedPorts: Effect.Effect<
      ReadonlyArray<{
        readonly projectId: ProjectId;
        readonly runtimeId: ProjectRuntimeId;
        readonly port: number;
      }>
    >;
    /** Starts a stopped runtime as a thread send would, only when a path needs probing. */
    readonly resolveDropPaths: (
      input: RuntimeDropPathsInput,
    ) => Effect.Effect<ReadonlyArray<RuntimeDropPathResult>>;
    /** Changes only; refreshes while someone listens. */
    readonly streamStates: Stream.Stream<ReadonlyArray<RuntimeProjectState>>;
  }
>()("t3/projectRuntimes/RuntimeService") {}

interface Target {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly projectRoot: string;
  readonly runtimeId: ProjectRuntimeId;
  readonly runtime: ProjectRuntimeConfig;
  readonly source: "auto" | "chosen";
  readonly key: string;
  readonly detectPath?: string;
}

interface KeyState {
  readonly state: RuntimeRunState;
  readonly since: string;
  readonly message?: string;
  readonly progress?: string;
  readonly stoppedBy?: RuntimeStoppedBy;
  readonly pathCheck?: RuntimePathCheckSummary;
}

interface ProjectEntry {
  readonly key: string;
  readonly runtimeId: string;
  readonly source: "auto" | "chosen";
}

interface ReadySession {
  readonly runtime: ProjectRuntimeConfig;
  readonly readyUntil: number;
  readonly pathChecks: ReadonlyMap<string, RuntimePathCheckResult>;
}

interface InFlightStart {
  fiber: Fiber.Fiber<void, RuntimeCommandError> | undefined;
  cancelled: boolean;
  readonly done: Deferred.Deferred<void, RuntimeCommandError>;
}

interface Snapshot {
  readonly keys: ReadonlyMap<string, KeyState>;
  readonly projects: ReadonlyMap<ProjectId, ProjectEntry>;
}

const progressLineListener = (onLine: (line: string) => void) => {
  const read = makeProgressLineReader();
  return (chunk: Uint8Array) => {
    const line = read(chunk);
    if (line !== null) onLine(line);
  };
};

const describeRunError = (error: ProcessRunError) =>
  error._tag === "ProcessSpawnError"
    ? `${error.message}: ${error.cause instanceof Error ? error.cause.message : String(error.cause)}`
    : error.message;

const isRunning = (runtime: ProjectRuntimeConfig, stdout: string) =>
  new RegExp(runtime.status.runningPattern).test(stdout.slice(0, RUNNING_PATTERN_INPUT_MAX_CHARS));

const wireStateOf = (
  entry: Pick<Target, "projectId" | "source"> & { readonly runtimeId: string },
  key: KeyState,
): RuntimeProjectState => ({
  projectId: entry.projectId,
  runtimeId: entry.runtimeId,
  state: key.state,
  source: entry.source,
  since: key.since,
  ...(key.message === undefined ? {} : { message: key.message }),
  ...(key.state === "starting" && key.progress !== undefined ? { progress: key.progress } : {}),
  ...(key.pathCheck === undefined ? {} : { pathCheck: key.pathCheck }),
  ...(key.state === "stopped" && key.stoppedBy !== undefined ? { stoppedBy: key.stoppedBy } : {}),
});

const toWireStates = (snapshot: Snapshot): ReadonlyArray<RuntimeProjectState> =>
  [...snapshot.projects]
    .flatMap(([projectId, entry]) => {
      const key = snapshot.keys.get(entry.key);
      return key === undefined ? [] : [wireStateOf({ projectId, ...entry }, key)];
    })
    .sort((a, b) => (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0));

/** The settings a project's resolution reads, so other settings writes skip the refresh. */
const resolutionSettingsOf = (settings: ServerSettings) =>
  JSON.stringify([
    settings.runtimes,
    settings.runIn,
    Object.entries(settings.projectSettingsOverrides).map(([projectId, overrides]) => [
      projectId,
      overrides.runIn,
    ]),
  ]);

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner;
  const projects = yield* ProjectStoreV2;
  const projection = yield* ProjectionStoreV2;
  const resolver = yield* ProjectRuntimeResolver;
  const settingsService = yield* ServerSettingsService;
  const startApprovals = yield* RuntimeStartApprovals;
  const relay = yield* RuntimePortRelay;
  const serverEnvironment = yield* ServerEnvironment;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const mcpEndpoint = Option.getOrUndefined(
    Option.map(yield* Effect.serviceOption(HttpServer.HttpServer), (server) =>
      mcpHttpEndpoint(server.address),
    ),
  );
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<
    ProcessRunner | Path.Path | FileSystem.FileSystem | SecureRandom.SecureRandom
  >();

  const snapshotRef = yield* SubscriptionRef.make<Snapshot>({
    keys: new Map(),
    projects: new Map(),
  });
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockFor = (key: string) => {
    let lock = locks.get(key);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(key, lock);
    }
    return lock;
  };

  const startsInFlight = new Map<string, InFlightStart>();

  const lastTargets = new Map<string, Target>();
  const portsLock = Semaphore.makeUnsafe(1);
  const portsCache = new Map<
    string,
    { readonly expiresAt: number; readonly ports: ReadonlyArray<RuntimePublishedPort> }
  >();
  const listenersCache = new Map<
    string,
    { readonly expiresAt: number; readonly ports: ReadonlyArray<number> }
  >();

  const hostLabel = runtimeHostLabel(platform);

  // Any state other than running ends the session, so nothing cached outlives the runtime it saw.
  const readySessions = new Map<string, ReadySession>();

  const register = (
    target: Pick<Target, "projectId" | "source" | "key"> & { readonly runtimeId: string },
  ) =>
    SubscriptionRef.update(snapshotRef, (snapshot) => ({
      ...snapshot,
      projects: new Map(snapshot.projects).set(target.projectId, {
        key: target.key,
        runtimeId: target.runtimeId,
        source: target.source,
      }),
    }));

  const setState = Effect.fn("RuntimeService.setState")(function* (
    key: string,
    next: {
      readonly state: RuntimeRunState;
      readonly message?: string;
      readonly pathCheck?: RuntimePathCheckSummary | null;
      readonly stoppedBy?: RuntimeStoppedBy;
    },
  ) {
    if (next.state !== "running") readySessions.delete(key);
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(snapshotRef, (snapshot) => {
      const previous = snapshot.keys.get(key);
      const pathCheck =
        next.pathCheck === undefined
          ? next.state === "running"
            ? previous?.pathCheck
            : undefined
          : (next.pathCheck ?? undefined);
      const state: KeyState = {
        state: next.state,
        since: previous?.state === next.state ? previous.since : now,
        ...(next.state === "error" && next.message !== undefined
          ? { message: truncate(next.message) }
          : {}),
        ...(pathCheck === undefined ? {} : { pathCheck }),
        ...(next.state === "stopped" && next.stoppedBy !== undefined
          ? { stoppedBy: next.stoppedBy }
          : {}),
      };
      return { ...snapshot, keys: new Map(snapshot.keys).set(key, state) };
    });
    // After the update, so a forward that saw "running" just before it is closed here.
    if (next.state !== "running") yield* relay.closeRuntime(key);
  });

  const setProgress = (key: string, progress: string) =>
    SubscriptionRef.update(snapshotRef, (snapshot) => {
      const previous = snapshot.keys.get(key);
      if (previous?.state !== "starting" || previous.progress === progress) return snapshot;
      return { ...snapshot, keys: new Map(snapshot.keys).set(key, { ...previous, progress }) };
    });

  const stateOf = (target: Target) =>
    SubscriptionRef.get(snapshotRef).pipe(
      Effect.map((snapshot) => {
        const key = snapshot.keys.get(target.key);
        return key === undefined ? undefined : wireStateOf(target, key);
      }),
    );

  const runState: RuntimeService["Service"]["runState"] = (runtimeId, projectRoot) =>
    SubscriptionRef.get(snapshotRef).pipe(
      Effect.map((snapshot) => snapshot.keys.get(runtimeKey(runtimeId, projectRoot))?.state),
    );

  const currentState = Effect.fn("RuntimeService.currentState")(function* (target: Target) {
    const state = yield* stateOf(target);
    return yield* state === undefined
      ? Effect.die(new Error("Runtime state is missing after a status check"))
      : Effect.succeed(state);
  });

  const reportMissing: RuntimeService["Service"]["reportMissing"] = Effect.fn(
    "RuntimeService.reportMissing",
  )(function* ({ projectId, projectRoot, resolution }) {
    const error = runtimeMissingError(projectId, resolution);
    const key = runtimeKey(resolution.runtimeId, projectRoot);
    yield* register({ projectId, runtimeId: resolution.runtimeId, source: "chosen", key });
    yield* setState(key, { state: "error", message: error.message });
    return yield* error;
  });

  const resolveProject = Effect.fn("RuntimeService.resolveProject")(function* (
    projectId: ProjectId,
  ) {
    const row = Option.getOrUndefined(yield* projects.get(projectId).pipe(Effect.orDie));
    if (row === undefined) return undefined;
    const resolution = yield* resolver.resolve({ projectId, workspaceRoot: row.workspaceRoot });
    return { row, resolution };
  });

  const toTarget = (
    row: { readonly workspaceRoot: string; readonly title: string },
    projectId: ProjectId,
    resolution: Extract<ProjectRuntimeResolution, { kind: "runtime" }>,
  ): Target => ({
    projectId,
    projectName: row.title,
    projectRoot: row.workspaceRoot,
    runtimeId: resolution.runtimeId,
    runtime: resolution.runtime,
    source: resolution.source,
    key: runtimeKey(resolution.runtimeId, row.workspaceRoot),
    ...(resolution.detectPath === undefined ? {} : { detectPath: resolution.detectPath }),
  });

  /** Host projects resolve to `undefined`; a missing runtime fails. */
  const resolveTarget = Effect.fn("RuntimeService.resolveTarget")(function* (projectId: ProjectId) {
    const resolved = yield* resolveProject(projectId);
    if (resolved === undefined || resolved.resolution.kind === "host") return undefined;
    if (resolved.resolution.kind === "missing") {
      return yield* reportMissing({
        projectId,
        projectRoot: resolved.row.workspaceRoot,
        resolution: resolved.resolution,
      });
    }
    const target = toTarget(resolved.row, projectId, resolved.resolution);
    yield* register(target);
    lastTargets.set(target.key, target);
    return target;
  });

  const requireTarget = Effect.fn("RuntimeService.requireTarget")(function* (projectId: ProjectId) {
    const target = yield* resolveTarget(projectId);
    return target ?? (yield* new RuntimeNotConfiguredError({ projectId }));
  });

  const commandError = (
    target: Target,
    step: "status" | "start" | "stop",
    details: {
      readonly exitCode: number | null;
      readonly timedOut?: boolean;
      readonly diagnostics?: string | undefined;
    },
  ) =>
    new RuntimeCommandError({
      runtimeId: target.runtimeId,
      displayName: target.runtime.displayName,
      step,
      exitCode: details.exitCode,
      timedOut: details.timedOut ?? false,
      ...(details.diagnostics === undefined ? {} : { diagnostics: details.diagnostics }),
    });

  const runCommand = Effect.fn("RuntimeService.runCommand")(function* (
    target: Target,
    step: "status" | "start" | "stop",
    command: ProjectRuntimeCommand,
    defaultTimeoutSeconds: number,
    onProgressLine?: (line: string) => void,
  ) {
    const expanded = expandProjectRuntimeArgs(
      command.args,
      projectRuntimePlaceholderValues(
        target.projectRoot,
        target.runtime.pathMap,
        target.projectRoot,
      ),
    );
    if (expanded._tag === "Missing") {
      return yield* commandError(target, step, {
        exitCode: null,
        diagnostics: `Unknown placeholders: ${expanded.placeholders.join(", ")}`,
      });
    }
    const output = yield* runHostExec(runner, {
      command: expanded.args[0]!,
      args: expanded.args.slice(1),
      timeoutSeconds: command.timeoutSeconds ?? defaultTimeoutSeconds,
      maxOutputBytes: 65_536,
      outputMode: "truncate",
      ...(onProgressLine === undefined
        ? {}
        : {
            onStdoutChunk: progressLineListener(onProgressLine),
            onStderrChunk: progressLineListener(onProgressLine),
          }),
    }).pipe(
      Effect.mapError((error) =>
        commandError(target, step, { exitCode: null, diagnostics: describeRunError(error) }),
      ),
    );
    if (output.timedOut)
      return yield* commandError(target, step, { exitCode: null, timedOut: true });
    if (output.code !== 0) {
      return yield* commandError(target, step, {
        exitCode: output.code,
        ...runtimeDiagnostics(output.stderr, output.stdout),
      });
    }
    return output;
  });

  const recordFailure = <A>(target: Target, effect: Effect.Effect<A, RuntimeCommandError>) =>
    effect.pipe(
      Effect.tapError((error) => setState(target.key, { state: "error", message: error.message })),
    );

  const refreshStatus = Effect.fn("RuntimeService.refreshStatus")(function* (target: Target) {
    const output = yield* recordFailure(
      target,
      runCommand(target, "status", target.runtime.status, STATUS_TIMEOUT_SECONDS),
    );
    const state = isRunning(target.runtime, output.stdout)
      ? ("running" as const)
      : ("stopped" as const);
    const stoppedBy =
      state === "stopped"
        ? yield* startApprovals.stoppedBy({
            projectId: target.projectId,
            runtimeId: target.runtimeId,
          })
        : undefined;
    yield* setState(target.key, { state, ...(stoppedBy === undefined ? {} : { stoppedBy }) });
    return state;
  });

  const runStart = Effect.fn("RuntimeService.runStart")(function* (target: Target) {
    let pendingProgress: string | undefined;
    yield* Effect.suspend(() => {
      const line = pendingProgress;
      pendingProgress = undefined;
      return line === undefined ? Effect.void : setProgress(target.key, line);
    }).pipe(Effect.repeat(Schedule.spaced(START_PROGRESS_INTERVAL)), Effect.forkScoped);
    yield* recordFailure(
      target,
      runCommand(target, "start", target.runtime.start, START_TIMEOUT_SECONDS, (line) => {
        pendingProgress = line;
      }),
    );
    const after = yield* refreshStatus(target);
    if (after !== "running") {
      return yield* recordFailure(
        target,
        Effect.fail(
          commandError(target, "start", {
            exitCode: null,
            diagnostics: "The start command finished, but the runtime does not report running.",
          }),
        ),
      );
    }
  });

  const claimStart = (target: Target) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        yield* setState(target.key, { state: "starting" });
        const entry: InFlightStart = {
          fiber: undefined,
          cancelled: false,
          done: yield* Deferred.make<void, RuntimeCommandError>(),
        };
        startsInFlight.set(target.key, entry);
        const run = runStart(target).pipe(
          Effect.scoped,
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              const cancelled = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
              if (cancelled) {
                entry.cancelled = true;
                yield* setState(target.key, { state: "error", message: START_CANCELLED_MESSAGE });
              }
              if (startsInFlight.get(target.key) === entry) startsInFlight.delete(target.key);
              yield* Deferred.done(
                entry.done,
                cancelled
                  ? Exit.fail(
                      commandError(target, "start", {
                        exitCode: null,
                        diagnostics: START_CANCELLED_MESSAGE,
                      }),
                    )
                  : exit,
              );
            }),
          ),
        );
        // Detach the start so a caller's interruption cannot cancel the work other callers wait on.
        entry.fiber = yield* Effect.forkIn(run, scope, { startImmediately: true });
        return entry;
      }),
    );

  const notApproved = Effect.fn("RuntimeService.notApproved")(function* (
    target: Target,
    reason: "not-approved" | "definition-changed" | "stopped-by-person" | "stopped-by-agent",
  ) {
    const descriptor = yield* serverEnvironment.getDescriptor;
    return yield* new RuntimeStartNotApprovedError({
      projectId: target.projectId,
      runtimeId: target.runtimeId,
      displayName: target.runtime.displayName,
      environmentLabel: descriptor.label,
      reason,
    });
  });

  const requireApproval = Effect.fn("RuntimeService.requireApproval")(function* (target: Target) {
    const approval = yield* startApprovals.approval({
      projectId: target.projectId,
      runtimeId: target.runtimeId,
      runtime: target.runtime,
      projectRoot: target.projectRoot,
      detectPath: target.detectPath,
    });
    if (approval === "approved") return;
    return yield* notApproved(
      target,
      approval === "changed" ? "definition-changed" : "not-approved",
    );
  });

  /** An automatic start follows neither kind of Stop. */
  const requireAutomaticStart = Effect.fn("RuntimeService.requireAutomaticStart")(function* (
    target: Target,
  ) {
    const stoppedBy = yield* startApprovals.stoppedBy({
      projectId: target.projectId,
      runtimeId: target.runtimeId,
    });
    if (stoppedBy !== undefined) {
      return yield* notApproved(
        target,
        stoppedBy === "person" ? "stopped-by-person" : "stopped-by-agent",
      );
    }
    yield* requireApproval(target);
  });

  const startBlocker: RuntimeService["Service"]["startBlocker"] = Effect.fn(
    "RuntimeService.startBlocker",
  )(
    function* (projectId) {
      const target = yield* resolveTarget(projectId);
      if (target === undefined) return undefined;
      const stoppedBy = yield* startApprovals.stoppedBy({
        projectId: target.projectId,
        runtimeId: target.runtimeId,
      });
      if (stoppedBy !== undefined) return "stopped" as const;
      const approval = yield* startApprovals.approval({
        projectId: target.projectId,
        runtimeId: target.runtimeId,
        runtime: target.runtime,
        projectRoot: target.projectRoot,
        detectPath: target.detectPath,
      });
      return approval === "approved" ? undefined : ("start-not-approved" as const);
    },
    Effect.orElseSucceed(() => undefined),
  );

  const pathsToCheck = Effect.fn("RuntimeService.pathsToCheck")(function* (
    target: Target,
    extraPaths: ReadonlyArray<{ readonly label: RuntimePathLabel; readonly hostPath: string }>,
  ) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const worktreesDirectory = resolveWorktreesDirectory(
      settings.worktreesDirectory,
      serverConfig.worktreesDir,
      path,
      home,
    );
    return [
      ...(worktreesDirectory === null
        ? []
        : [
            {
              label: "worktrees" as const,
              hostPath: path.join(
                worktreesDirectory,
                path.basename(path.resolve(target.projectRoot)),
              ),
            },
          ]),
      { label: "attachments" as const, hostPath: serverConfig.attachmentsDir },
      ...extraPaths,
    ];
  });

  // Inside the runtime the provider looks under its own home, so a host home maps to `~/`.
  const defaultHomeOf = Effect.fn("RuntimeService.defaultHomeOf")(function* (
    label: ProviderHomeLabel,
  ) {
    const hostPath =
      label === "claudeHome"
        ? yield* resolveClaudeHomePath({ homePath: "" }, hostEnvironment).pipe(
            Effect.provideService(Path.Path, path),
          )
        : path.join(home, ".codex");
    const relative = path.relative(home, hostPath);
    const insideHome = relative !== "" && isWithinRoot(path, hostPath, home);
    return { label, hostPath, ...(insideHome ? { runtimePath: `~/${relative}` } : {}) };
  });

  const checkPaths = Effect.fn("RuntimeService.checkPaths")(function* (
    target: Target,
    paths: ReadonlyArray<{ readonly label: RuntimePathLabel; readonly hostPath: string }>,
    defaultHomes: ReadonlyArray<{
      readonly label: RuntimePathLabel;
      readonly hostPath: string;
      readonly runtimePath?: string;
    }> = [],
  ) {
    const result = yield* runRuntimePathCheck({
      runtime: target.runtime,
      runtimeId: target.runtimeId,
      projectRoot: target.projectRoot,
      ...(mcpEndpoint === undefined ? {} : { mcpEndpoint }),
      paths,
      defaultHomes,
    }).pipe(
      Effect.provideContext(context),
      Effect.tapError((error) => {
        readySessions.delete(target.key);
        return error._tag === "RuntimeUnavailableError"
          ? setState(target.key, { state: "error", message: error.message })
          : setState(target.key, {
              state: "running",
              pathCheck: { status: "failed", message: truncate(error.message) },
            });
      }),
    );
    const checked = {
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      checkedCount: result.checkedCount,
      problems: result.problems,
      ...(result.mcpUnreachable === undefined ? {} : { mcpUnreachable: result.mcpUnreachable }),
    };
    if (result.problems.length > 0) {
      readySessions.delete(target.key);
      const error = new RuntimePathCheckError({
        runtimeId: target.runtimeId,
        displayName: target.runtime.displayName,
        projectName: target.projectName,
        hostLabel,
        problems: result.problems,
      });
      yield* setState(target.key, {
        state: "running",
        pathCheck: {
          status: "failed",
          message: truncate(error.message),
          ...checked,
        },
      });
      return { result, error };
    }
    const warnings = [
      ...(result.warning === undefined
        ? []
        : [formatWorkdirWarning(target.runtime.displayName, result.warning)]),
      ...(result.mcpUnreachable === undefined
        ? []
        : [formatMcpUnreachableWarning(target.runtime.displayName, result.mcpUnreachable.url)]),
    ];
    yield* setState(target.key, {
      state: "running",
      pathCheck:
        warnings.length === 0
          ? { status: "ok", ...checked }
          : { status: "warning", message: truncate(warnings.join(" ")), ...checked },
    });
    return { result, error: undefined };
  });

  const withLock = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
    lockFor(key).withPermit(effect);

  const ensureReady: RuntimeService["Service"]["ensureReady"] = Effect.fn(
    "RuntimeService.ensureReady",
  )(function* ({ projectId, extraPaths, defaultHome, onProgress }) {
    const target = yield* resolveTarget(projectId);
    if (target === undefined) return null;
    // A settings change replaces the runtime object, so a session from older settings is dropped.
    const currentSession = () => {
      const session = readySessions.get(target.key);
      if (session === undefined || session.runtime === target.runtime) return session;
      readySessions.delete(target.key);
      return undefined;
    };
    const pending = yield* withLock(
      target.key,
      Effect.gen(function* () {
        const inFlight = startsInFlight.get(target.key);
        if (inFlight !== undefined) {
          if (onProgress !== undefined) yield* onProgress({ _tag: "starting" });
          return { start: inFlight, refreshed: true };
        }
        if ((currentSession()?.readyUntil ?? 0) > (yield* Clock.currentTimeMillis)) {
          return { start: undefined, refreshed: false };
        }
        if ((yield* refreshStatus(target)) !== "stopped") {
          return { start: undefined, refreshed: true };
        }
        yield* requireAutomaticStart(target);
        if (onProgress !== undefined) yield* onProgress({ _tag: "starting" });
        return { start: yield* claimStart(target), refreshed: true };
      }),
    );
    if (pending.start !== undefined) yield* Deferred.await(pending.start.done);
    return yield* withLock(
      target.key,
      Effect.gen(function* () {
        let session = currentSession();
        let readyUntil = session?.readyUntil ?? 0;
        if (pending.refreshed) {
          readyUntil = (yield* Clock.currentTimeMillis) + READY_TTL_MS;
          session = currentSession();
        }
        const paths = yield* pathsToCheck(target, extraPaths ?? []);
        const defaultHomes = defaultHome === undefined ? [] : [yield* defaultHomeOf(defaultHome)];
        const pathsKey = [
          ...paths.map((entry) => `${entry.label}\0${entry.hostPath}`),
          ...defaultHomes.map((entry) => `default:${entry.label}\0${entry.hostPath}`),
        ].join("\0");
        let pathCheck = session?.pathChecks.get(pathsKey);
        if (pathCheck === undefined) {
          if (onProgress !== undefined) yield* onProgress({ _tag: "checkingPaths" });
          const { result, error } = yield* checkPaths(target, paths, defaultHomes);
          if (error !== undefined) return yield* error;
          pathCheck = result;
        }
        // A failure or worktree change reported while this ran replaced the session: keep that.
        if (readySessions.get(target.key) === session) {
          readySessions.set(target.key, {
            runtime: target.runtime,
            readyUntil,
            pathChecks: new Map(session?.pathChecks).set(pathsKey, pathCheck),
          });
        }
        return {
          runtimeId: target.runtimeId,
          runtime: target.runtime,
          source: target.source,
          projectRoot: target.projectRoot,
          runtimeProjectRoot: toRuntimePath(target.runtime.pathMap, target.projectRoot),
          pathCheck,
        } satisfies RuntimeReady;
      }),
    );
  });

  const start: RuntimeService["Service"]["start"] = Effect.fn("RuntimeService.start")(
    function* (projectId) {
      const target = yield* requireTarget(projectId);
      const inFlight = yield* withLock(
        target.key,
        Effect.gen(function* () {
          readySessions.delete(target.key);
          const joined = startsInFlight.get(target.key);
          if (joined !== undefined) return joined;
          if ((yield* refreshStatus(target)) === "stopped") {
            const stoppedBy = yield* startApprovals.stoppedBy({
              projectId: target.projectId,
              runtimeId: target.runtimeId,
            });
            if (stoppedBy === "person") return yield* notApproved(target, "stopped-by-person");
            yield* requireApproval(target);
            yield* startApprovals.clearAgentStop({
              projectId: target.projectId,
              runtimeId: target.runtimeId,
            });
            return yield* claimStart(target);
          }
          return undefined;
        }),
      );
      if (inFlight !== undefined) {
        // Whoever cancelled the start meant it; the caller gets the state it left behind.
        yield* Deferred.await(inFlight.done).pipe(
          Effect.catchIf(
            () => inFlight.cancelled,
            () => Effect.void,
          ),
        );
      }
      return yield* currentState(target);
    },
  );

  const stop: RuntimeService["Service"]["stop"] = Effect.fn("RuntimeService.stop")(
    function* (projectId, by) {
      const target = yield* requireTarget(projectId);
      const stopCommand = target.runtime.stop;
      if (stopCommand === undefined) {
        return yield* commandError(target, "stop", {
          exitCode: null,
          diagnostics: "No stop command is configured for this runtime.",
        });
      }
      return yield* withLock(
        target.key,
        Effect.gen(function* () {
          readySessions.delete(target.key);
          yield* startApprovals.recordStop({
            projectId: target.projectId,
            runtimeId: target.runtimeId,
            by,
          });
          const inFlight = startsInFlight.get(target.key);
          if (inFlight?.fiber !== undefined) yield* Fiber.interrupt(inFlight.fiber);
          yield* recordFailure(
            target,
            runCommand(target, "stop", stopCommand, STOP_TIMEOUT_SECONDS),
          );
          yield* refreshStatus(target);
          return yield* currentState(target);
        }),
      );
    },
  );

  const cancelStart: RuntimeService["Service"]["cancelStart"] = Effect.fn(
    "RuntimeService.cancelStart",
  )(function* (projectId) {
    const target = yield* requireTarget(projectId);
    return yield* withLock(
      target.key,
      Effect.gen(function* () {
        const inFlight = startsInFlight.get(target.key);
        if (inFlight?.fiber === undefined) return yield* currentState(target);
        yield* Fiber.interrupt(inFlight.fiber);
        // The start may have finished before the interrupt reached it: then there is nothing to undo.
        if (!inFlight.cancelled) return yield* currentState(target);
        readySessions.delete(target.key);
        const stopCommand = target.runtime.stop;
        const recordPersonStop = startApprovals.recordStop({
          projectId: target.projectId,
          runtimeId: target.runtimeId,
          by: "person",
        });
        if (stopCommand !== undefined) {
          yield* recordPersonStop;
          yield* recordFailure(
            target,
            runCommand(target, "stop", stopCommand, STOP_TIMEOUT_SECONDS),
          );
          yield* refreshStatus(target);
          return yield* currentState(target);
        }
        if ((yield* refreshStatus(target)) === "running") {
          return yield* commandError(target, "stop", {
            exitCode: null,
            diagnostics:
              "The start command was ended, but the runtime reports running and has no stop command, so it is still up.",
          });
        }
        yield* recordPersonStop;
        yield* setState(target.key, { state: "stopped", stoppedBy: "person" });
        return yield* currentState(target);
      }),
    );
  });

  const check: RuntimeService["Service"]["check"] = Effect.fn("RuntimeService.check")(
    function* (projectId) {
      const target = yield* requireTarget(projectId);
      return yield* withLock(
        target.key,
        Effect.gen(function* () {
          if (startsInFlight.has(target.key)) return yield* currentState(target);
          if ((yield* refreshStatus(target)) === "running") {
            yield* checkPaths(target, yield* pathsToCheck(target, []));
          }
          return yield* currentState(target);
        }),
      );
    },
  );

  const getProjectRuntime: RuntimeService["Service"]["getProjectRuntime"] = Effect.fn(
    "RuntimeService.getProjectRuntime",
  )(function* (projectId) {
    const resolved = yield* resolveProject(projectId);
    if (resolved === undefined) return null;
    const { resolution, row } = resolved;
    const projectRoot = row.workspaceRoot;
    if (resolution.kind !== "runtime") return { resolution, state: undefined, projectRoot };
    return {
      resolution,
      state: yield* stateOf(toTarget(row, projectId, resolution)),
      projectRoot,
    };
  });

  const checkRuntime: RuntimeService["Service"]["checkRuntime"] = Effect.fn(
    "RuntimeService.checkRuntime",
  )(function* ({ runtimeId, projectId, checkPaths: shouldCheckPaths }) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const runtime = projectRuntimeById(settings.runtimes, runtimeId);
    if (runtime === undefined) return { status: { _tag: "NotConfigured" } };
    const row = Option.getOrUndefined(yield* projects.get(projectId).pipe(Effect.orDie));
    const failed = (detail: string, exitCode?: number | null) =>
      ({
        status: {
          _tag: "Failed",
          detail: tail(detail),
          ...(exitCode === undefined || exitCode === null ? {} : { exitCode }),
        },
        ...(shouldCheckPaths ? { pathCheck: { _tag: "SkippedStatusFailed" } } : {}),
      }) satisfies ProjectRuntimeCheckResult;
    if (row === undefined) return failed("The project was not found.");

    const target = toTarget(row, projectId, {
      kind: "runtime",
      source: "chosen",
      runtimeId,
      runtime,
    });
    const statusOutcome = yield* runCommand(
      target,
      "status",
      runtime.status,
      STATUS_TIMEOUT_SECONDS,
    ).pipe(Effect.result);
    if (statusOutcome._tag === "Failure") {
      return failed(statusOutcome.failure.message, statusOutcome.failure.exitCode);
    }
    if (!isRunning(runtime, statusOutcome.success.stdout)) {
      return {
        status: { _tag: "Stopped" },
        ...(shouldCheckPaths ? { pathCheck: { _tag: "SkippedNotRunning" } } : {}),
      };
    }
    if (!shouldCheckPaths) return { status: { _tag: "Running" } };

    const pathOutcome = yield* runRuntimePathCheck({
      runtime,
      runtimeId,
      projectRoot: target.projectRoot,
      ...(mcpEndpoint === undefined ? {} : { mcpEndpoint }),
      paths: yield* pathsToCheck(target, []),
    }).pipe(Effect.provideContext(context), Effect.result);
    if (pathOutcome._tag === "Failure") return failed(pathOutcome.failure.message);
    return {
      status: { _tag: "Running" },
      pathCheck: {
        _tag: "Checked",
        ok: pathOutcome.success.problems.length === 0,
        ...pathOutcome.success,
      },
    };
  });

  const detectRuntime: RuntimeService["Service"]["detectRuntime"] = Effect.fn(
    "RuntimeService.detectRuntime",
  )(function* (projectId) {
    const row = Option.getOrUndefined(yield* projects.get(projectId).pipe(Effect.orDie));
    if (row === undefined) return { _tag: "ProjectNotFound" };
    const detected = yield* resolver.detect({ workspaceRoot: row.workspaceRoot });
    return detected === null
      ? { _tag: "NoMatch" }
      : { _tag: "Matched", runtimeId: detected.runtimeId, detectPath: detected.detectPath };
  });

  const refreshInBackground = (target: Target) =>
    startsInFlight.has(target.key)
      ? Effect.void
      : lockFor(target.key).withPermitsIfAvailable(1)(refreshStatus(target)).pipe(Effect.ignore);

  const reportExecExit: RuntimeService["Service"]["reportExecExit"] = Effect.fn(
    "RuntimeService.reportExecExit",
  )(function* ({ projectId, code, stderr, markerSeen }) {
    const resolved = yield* resolveProject(projectId);
    if (resolved === undefined || resolved.resolution.kind !== "runtime") return;
    const target = toTarget(resolved.row, projectId, resolved.resolution);
    if (!isRuntimeFailureExit(target.runtime, code, markerSeen)) return;
    if (startsInFlight.has(target.key)) return;
    const error = new RuntimeUnavailableError({
      runtimeId: target.runtimeId,
      displayName: target.runtime.displayName,
      exitCode: code!,
      ...runtimeDiagnostics(stderr),
    });
    yield* register(target);
    lastTargets.set(target.key, target);
    yield* setState(target.key, { state: "error", message: error.message });
    yield* refreshInBackground(target).pipe(Effect.forkIn(scope));
    return yield* error;
  });

  const reportWorktreeChange: RuntimeService["Service"]["reportWorktreeChange"] = Effect.fn(
    "RuntimeService.reportWorktreeChange",
  )(function* (projectId) {
    const resolved = yield* resolveProject(projectId);
    if (resolved === undefined || resolved.resolution.kind !== "runtime") return;
    const key = runtimeKey(resolved.resolution.runtimeId, resolved.row.workspaceRoot);
    const session = readySessions.get(key);
    if (session !== undefined) readySessions.set(key, { ...session, pathChecks: new Map() });
  });

  // Without configured runtimes only projects that already failed can still be in a state worth
  // re-checking, so refresh does not read every project's t3.json.
  const knownProjectRows = Effect.gen(function* () {
    const known = yield* SubscriptionRef.get(snapshotRef).pipe(
      Effect.map((snapshot) => [...snapshot.projects.keys()]),
    );
    const rows = yield* Effect.forEach(known, (projectId) =>
      projects.get(projectId).pipe(Effect.orDie),
    );
    return rows.flatMap((row) => (Option.isSome(row) ? [row.value] : []));
  });

  const refresh = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
    const configured = hasProjectRuntimes(settings.runtimes);
    if (!configured && (yield* SubscriptionRef.get(snapshotRef)).projects.size === 0) return;
    const rows = yield* configured ? projects.list().pipe(Effect.orDie) : knownProjectRows;
    const resolutions = yield* resolver.resolveAll(
      rows.map((row) => ({ projectId: row.projectId, workspaceRoot: row.workspaceRoot })),
    );
    const resolved = rows.map((row, index) => ({ row, resolution: resolutions[index]! }));

    const active = new Map<ProjectId, ProjectEntry>();
    const targets = new Map<string, Target>();
    const missing = new Map<string, string>();
    for (const { row, resolution } of resolved) {
      if (resolution.kind === "host") continue;
      if (resolution.kind === "missing") {
        const key = runtimeKey(resolution.runtimeId, row.workspaceRoot);
        active.set(row.projectId, { key, runtimeId: resolution.runtimeId, source: "chosen" });
        missing.set(key, runtimeMissingError(row.projectId, resolution).message);
        continue;
      }
      const target = toTarget(row, row.projectId, resolution);
      active.set(row.projectId, {
        key: target.key,
        runtimeId: target.runtimeId,
        source: target.source,
      });
      targets.set(target.key, target);
    }

    const activeKeys = new Set([...active.values()].map((entry) => entry.key));
    for (const key of [...lastTargets.keys(), ...portsCache.keys(), ...listenersCache.keys()]) {
      if (!activeKeys.has(key)) {
        lastTargets.delete(key);
        portsCache.delete(key);
        listenersCache.delete(key);
        yield* relay.closeRuntime(key);
      }
    }
    for (const [key, target] of targets) lastTargets.set(key, target);
    yield* SubscriptionRef.update(snapshotRef, (snapshot) => {
      return {
        projects: active,
        keys: new Map([...snapshot.keys].filter(([key]) => activeKeys.has(key))),
      };
    });
    for (const [key, message] of missing) yield* setState(key, { state: "error", message });
    yield* Effect.forEach(targets.values(), refreshInBackground, {
      concurrency: REFRESH_CONCURRENCY,
      discard: true,
    });
  });

  const runPortsCommand = Effect.fn("RuntimeService.runPortsCommand")(function* (
    target: Target,
    command: ProjectRuntimeCommand,
  ) {
    return yield* Effect.gen(function* () {
      const expanded = expandProjectRuntimeArgs(
        command.args,
        projectRuntimePlaceholderValues(
          target.projectRoot,
          target.runtime.pathMap,
          target.projectRoot,
        ),
      );
      if (expanded._tag === "Missing") return [];
      const output = yield* runHostExec(runner, {
        command: expanded.args[0]!,
        args: expanded.args.slice(1),
        timeoutSeconds: command.timeoutSeconds ?? PORTS_TIMEOUT_SECONDS,
        maxOutputBytes: 65_536,
        outputMode: "truncate",
      });
      return output.timedOut || output.code !== 0 ? [] : parseRuntimePorts(output.stdout);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("Runtime ports command failed", {
          runtimeId: target.runtimeId,
          cause,
        }).pipe(Effect.as([] as ReadonlyArray<RuntimePublishedPort>)),
      ),
    );
  });

  const cachedPorts = Effect.fnUntraced(function* <Port>(
    cache: Map<string, { readonly expiresAt: number; readonly ports: ReadonlyArray<Port> }>,
    key: string,
    now: number,
    load: Effect.Effect<ReadonlyArray<Port>>,
  ) {
    let cached = cache.get(key);
    if (cached === undefined || cached.expiresAt <= now) {
      cached = { expiresAt: now + PORTS_CACHE_MS, ports: yield* load };
      cache.set(key, cached);
    }
    return cached;
  });

  const forwardToRelay = (target: Target, port: number) =>
    relay.forward({
      key: target.key,
      runtime: target.runtime,
      projectRoot: target.projectRoot,
      port,
      isRunning: runState(target.runtimeId, target.projectRoot).pipe(
        Effect.map((state) => state === "running"),
      ),
    });

  const runListenersCommand = Effect.fn("RuntimeService.runListenersCommand")(function* (
    target: Target,
  ) {
    return yield* Effect.gen(function* () {
      const command = buildRuntimeListenersCommand(target.runtime, target.projectRoot);
      const output = yield* runHostExec(runner, {
        command: command.command,
        args: command.args,
        timeoutSeconds: PORTS_TIMEOUT_SECONDS,
        maxOutputBytes: 1_048_576,
        outputMode: "truncate",
      });
      if (output.timedOut || output.code !== 0) return [];
      const ports = new Set(parseProcNetTcp(output.stdout).map(({ port }) => port));
      return [...ports].toSorted((left, right) => left - right).slice(0, MAX_PORTS);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("Runtime listeners command failed", {
          runtimeId: target.runtimeId,
          cause,
        }).pipe(Effect.as([] as ReadonlyArray<number>)),
      ),
    );
  });

  const publishedHostPorts = (target: Target, now: number) =>
    target.runtime.ports === undefined
      ? Effect.succeed(new Set<number>())
      : cachedPorts(
          portsCache,
          target.key,
          now,
          runPortsCommand(target, target.runtime.ports),
        ).pipe(Effect.map(({ ports }) => new Set(ports.map(({ hostPort }) => hostPort))));

  const forwardedPorts = Effect.fn("RuntimeService.forwardedPorts")(function* () {
    return yield* portsLock.withPermit(
      Effect.gen(function* () {
        const snapshot = yield* SubscriptionRef.get(snapshotRef);
        const now = yield* Clock.currentTimeMillis;
        const running = [...snapshot.keys].flatMap(([key, keyState]) => {
          const target = lastTargets.get(key);
          return keyState.state === "running" && target !== undefined ? [{ key, target }] : [];
        });
        const forwardedByKey = yield* Effect.forEach(
          running,
          Effect.fnUntraced(function* ({ key, target }) {
            const [published, listeners] = yield* Effect.all(
              [
                publishedHostPorts(target, now),
                cachedPorts(listenersCache, key, now, runListenersCommand(target)),
              ],
              { concurrency: 2 },
            );
            const forwarded: Array<number> = [];
            for (const port of listeners.ports) {
              if (published.has(port)) continue;
              // shortcut: a forward stays bound after its container port stops listening, until the runtime stops; add a per-port release in the relay when a user hits a host bind clash.
              const isForwarded = yield* forwardToRelay(target, port).pipe(
                Effect.as(true),
                Effect.catch((error) =>
                  Effect.logDebug("Runtime port not forwarded", {
                    runtimeId: target.runtimeId,
                    port,
                    error,
                  }).pipe(Effect.as(false)),
                ),
              );
              if (isForwarded) forwarded.push(port);
            }
            return { key, target, forwarded };
          }),
          { concurrency: 4 },
        );
        const found: Array<{
          readonly projectId: ProjectId;
          readonly runtimeId: ProjectRuntimeId;
          readonly port: number;
        }> = [];
        for (const { key, target, forwarded } of forwardedByKey) {
          for (const [projectId, entry] of snapshot.projects) {
            if (entry.key !== key) continue;
            for (const port of forwarded) {
              found.push({ projectId, runtimeId: target.runtimeId, port });
            }
          }
        }
        return found;
      }),
    );
  });

  const knownTargets = Effect.fn("RuntimeService.knownTargets")(function* () {
    const snapshot = yield* SubscriptionRef.get(snapshotRef);
    return [...lastTargets].map(([key, target]) => ({
      runtimeId: target.runtimeId,
      runtime: target.runtime,
      projectRoot: target.projectRoot,
      projectTitle: target.projectName,
      state: snapshot.keys.get(key)?.state,
    }));
  });

  const publishedPorts = Effect.fn("RuntimeService.publishedPorts")(function* () {
    return yield* portsLock.withPermit(
      Effect.gen(function* () {
        const snapshot = yield* SubscriptionRef.get(snapshotRef);
        const now = yield* Clock.currentTimeMillis;
        const found: Array<{
          readonly projectId: ProjectId;
          readonly runtimeId: ProjectRuntimeId;
          readonly port: number;
          readonly url?: string;
        }> = [];
        for (const [key, keyState] of snapshot.keys) {
          const target = lastTargets.get(key);
          const command = target?.runtime.ports;
          if (keyState.state !== "running" || target === undefined || command === undefined) {
            continue;
          }
          const cached = yield* cachedPorts(portsCache, key, now, runPortsCommand(target, command));
          for (const [projectId, entry] of snapshot.projects) {
            if (entry.key !== key) continue;
            for (const { hostPort, url } of cached.ports) {
              found.push({
                projectId,
                runtimeId: target.runtimeId,
                port: hostPort,
                ...(url === undefined ? {} : { url }),
              });
            }
          }
        }
        return found;
      }),
    );
  });

  const streamStates = yield* Stream.merge(
    SubscriptionRef.changes(snapshotRef).pipe(Stream.map(toWireStates)),
    Stream.merge(
      Stream.fromEffectSchedule(refresh, Schedule.spaced(REFRESH_INTERVAL)).pipe(Stream.drain),
      Stream.concat(
        Stream.fromEffect(settingsService.getSettings.pipe(Effect.orDie)),
        settingsService.streamChanges,
      ).pipe(
        Stream.map(resolutionSettingsOf),
        Stream.changes,
        Stream.drop(1),
        Stream.mapEffect(() => refresh),
        Stream.drain,
      ),
    ),
  ).pipe(
    Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );

  const forwardPort: RuntimeService["Service"]["forwardPort"] = Effect.fn(
    "RuntimeService.forwardPort",
  )(function* ({ projectId, port }) {
    const resolved = yield* resolveProject(projectId);
    if (resolved === undefined || resolved.resolution.kind !== "runtime") return;
    const target = toTarget(resolved.row, projectId, resolved.resolution);
    if ((yield* runState(target.runtimeId, target.projectRoot)) !== "running") return;
    const now = yield* Clock.currentTimeMillis;
    const [published, listeners] = yield* portsLock.withPermit(
      Effect.all(
        [
          publishedHostPorts(target, now),
          cachedPorts(listenersCache, target.key, now, runListenersCommand(target)),
        ],
        { concurrency: 2 },
      ),
    );
    if (published.has(port) || !listeners.ports.includes(port)) return;
    yield* forwardToRelay(target, port);
  });

  const resolveDropPaths: RuntimeService["Service"]["resolveDropPaths"] = Effect.fn(
    "RuntimeService.resolveDropPaths",
  )(function* (input) {
    const unchanged = () =>
      input.paths.map((hostPath) => ({ _tag: "Mapped" as const, hostPath, path: hostPath }));
    const shell = yield* projection
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell?.runIn === RUN_IN_HOST) return unchanged();
    const projectId = shell?.projectId ?? input.projectId;
    const resolved = yield* resolveProject(projectId);
    if (
      resolved === undefined ||
      resolved.resolution.kind !== "runtime" ||
      !projectRuntimeRoutes(resolved.resolution.runtime).agents
    ) {
      return unchanged();
    }
    const target = toTarget(resolved.row, projectId, resolved.resolution);
    const { pathMap } = target.runtime;
    const sharedRoots = [
      target.projectRoot,
      ...(yield* pathsToCheck(target, [])).map((entry) => entry.hostPath),
    ];
    const threadDir = droppedCopiesThreadDir({
      attachmentsDir: serverConfig.attachmentsDir,
      threadId: input.threadId,
    });

    const checked = yield* Effect.forEach(input.paths, (hostPath) =>
      Effect.gen(function* () {
        const normalized = path.resolve(hostPath);
        const runtimePath = toRuntimePath(pathMap, normalized);
        if (sharedRoots.some((root) => isWithinRoot(path, normalized, root))) {
          return { _tag: "Mapped" as const, hostPath, path: runtimePath };
        }
        const name = path.basename(normalized);
        const stat = yield* fs.realPath(normalized).pipe(
          Effect.flatMap((realPath) =>
            fs.stat(realPath).pipe(Effect.map((info) => ({ realPath, info }))),
          ),
          Effect.result,
        );
        if (stat._tag === "Failure") {
          return {
            _tag: "Failed" as const,
            hostPath,
            message: truncate(
              `"${name}" doesn't exist on the ${hostLabel}, or T3 Code can't read it.`,
            ),
          };
        }
        const { realPath, info } = stat.success;
        if (info.type !== "File" && info.type !== "Directory") {
          return {
            _tag: "Failed" as const,
            hostPath,
            message: truncate(
              `"${name}" isn't a file or folder, so T3 Code can't copy it into the runtime.`,
            ),
          };
        }
        return {
          _tag: "Pending" as const,
          hostPath,
          runtimePath,
          name,
          realPath,
          type: info.type,
          size: Number(info.size),
        };
      }),
    );
    const pending = checked.filter((entry) => entry._tag === "Pending");

    const running = runState(target.runtimeId, target.projectRoot).pipe(
      Effect.map((state) => state === "running"),
    );
    // A refused or failed start leaves the runtime down, so every pending item is copied.
    const probeable =
      pending.length > 0 &&
      ((yield* running) ||
        (yield* ensureReady({ projectId }).pipe(Effect.ignore, Effect.andThen(running))));
    const visible = probeable
      ? yield* probeRuntimePaths({
          runtime: target.runtime,
          projectRoot: target.projectRoot,
          entries: pending.map((entry) => ({
            runtimePath: entry.runtimePath,
            // The same path can mount a different file, so a file must match in size.
            expect: entry.type === "Directory" ? "directory" : entry.size,
          })),
        }).pipe(Effect.provideContext(context))
      : undefined;
    const visibleEntries = new Set(pending.filter((_, position) => visible?.[position] === true));
    const results = yield* Effect.forEach(checked, (entry) =>
      Effect.gen(function* () {
        if (entry._tag !== "Pending") return entry;
        const { hostPath } = entry;
        if (visibleEntries.has(entry)) {
          return { _tag: "Mapped" as const, hostPath, path: entry.runtimePath };
        }
        if (threadDir === null) {
          return { ...dropCopyFailed(entry.name, "the thread has no staging folder."), hostPath };
        }
        const staged = yield* stageDroppedCopy({
          realPath: entry.realPath,
          name: entry.name,
          type: entry.type,
          size: entry.size,
          threadDir,
        }).pipe(Effect.provideContext(context));
        return staged._tag === "Copied"
          ? { _tag: "Copied" as const, hostPath, path: toRuntimePath(pathMap, staged.hostPath) }
          : { ...staged, hostPath };
      }),
    );
    // Forked after staging so the sweep can't remove a thread folder a copy is landing in.
    if (threadDir !== null && pending.some((entry) => !visibleEntries.has(entry))) {
      yield* sweepStaleDroppedCopies(fs, {
        attachmentsDir: serverConfig.attachmentsDir,
        nowMs: yield* Clock.currentTimeMillis,
      }).pipe(Effect.forkIn(scope));
    }
    return results;
  });

  return RuntimeService.of({
    ensureReady,
    start,
    stop,
    cancelStart,
    check,
    runState,
    getProjectRuntime,
    startBlocker,
    reportExecExit,
    reportWorktreeChange,
    checkRuntime,
    detectRuntime,
    reportMissing,
    refresh,
    forwardPort,
    knownTargets: knownTargets(),
    publishedPorts: publishedPorts(),
    forwardedPorts: forwardedPorts(),
    resolveDropPaths,
    streamStates,
  });
});

export const layer = Layer.effect(RuntimeService, make);
