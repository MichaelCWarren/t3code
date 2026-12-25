import type {
  ProjectId,
  ProviderThreadId,
  ThreadId,
  ProviderSessionId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  PROJECT_RUNTIME_EXEC_FAILED_CODE,
  PROJECT_RUNTIME_MISSING_CODE,
  PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE,
  PROJECT_RUNTIME_PROVIDER_UNSUPPORTED_CODE,
  PROJECT_RUNTIME_START_FAILED_CODE,
  PROJECT_RUNTIME_START_NOT_APPROVED_CODE,
  type ProjectRuntimeConfig,
  type ProjectRuntimeTarget,
} from "@t3tools/contracts/projectRuntimes";
import { RuntimeMissingError } from "@t3tools/contracts/projectRuntimeState";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import {
  projectRuntimeRoutes,
  projectRuntimeSupportsDriver,
  toHostPath,
  toRuntimePath,
} from "@t3tools/shared/projectRuntimes";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { EventSinkV2Shape } from "../../orchestration-v2/EventSink.ts";
import type { ProviderSessionManagerV2Shape } from "../../orchestration-v2/ProviderSessionManager.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ProjectRuntimeResolver } from "../ProjectRuntimeResolver.ts";
import { RuntimeService } from "../RuntimeService.ts";
import {
  HOST_RUNTIME_KEY,
  runtimeKey,
  type RuntimeProcessMarker,
  type RuntimeStopMode,
} from "../runtimeExec.ts";
import { RuntimeExecCleanup } from "../RuntimeExecCleanup.ts";
import {
  formatMcpUnreachableWarning,
  formatUnsharedHomeWarning,
  runtimeHostUrl,
} from "../runtimePathCheck.ts";
import { RuntimeExecFailedError, RuntimeProviderUnsupportedError } from "./errors.ts";

export interface RuntimeSessionsShape {
  /** Succeeds with `undefined` for a project that runs on the host. */
  readonly target: (input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly driver: ProviderDriverKind | undefined;
    readonly instanceId: ProviderInstanceId;
    readonly customHomePath?: string | undefined;
  }) => Effect.Effect<
    ProjectRuntimeTarget | undefined,
    RuntimeProviderUnsupportedError | RuntimeMissingError
  >;
  /**
   * `target` for a stored project. Never fails: a missing project or failed lookup is
   * `undefined`, and turn start resolves the runtime again. Host-only sessions read nothing.
   */
  readonly projectTarget: (input: {
    readonly projectId: ProjectId;
    readonly driver: ProviderDriverKind | undefined;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<ProjectRuntimeTarget | undefined>;
  readonly ensureReady: RuntimeService["Service"]["ensureReady"];
  readonly sessionKey: (providerSessionId: ProviderSessionId) => string | undefined;
  readonly recordSessionKey: (providerSessionId: ProviderSessionId, key: string) => void;
  /** The runtime the thread's agent last ran in; `undefined` when it ran on the host. */
  readonly threadRuntime: (threadId: ThreadId) => ProjectRuntimeTarget | undefined;
  readonly recordThreadRuntime: (
    threadId: ThreadId,
    runtime: ProjectRuntimeTarget | undefined,
  ) => void;
  readonly recordUnsharedHomes: (key: string, labels: ReadonlySet<string>) => void;
  /** Whether the runtime's agent sees the host's default home for this provider. Unknown counts as no. */
  readonly sharesProviderHome: (
    target: ProjectRuntimeTarget,
    label: "claudeHome" | "codexHome",
  ) => boolean;
  /** Never fails: a process that cannot be signalled is already gone, or the runtime is. */
  readonly stopInside: (input: {
    readonly runtime: ProjectRuntimeConfig;
    readonly projectRoot: string;
    readonly marker: RuntimeProcessMarker;
    readonly mode?: RuntimeStopMode;
    /** Called once the stop has finished, so the launch's leftover record can go. */
    readonly forget?: () => void;
  }) => Effect.Effect<void>;
  /** Records a launch before it spawns so a later startup can clean up after it; returns its `forget`. */
  readonly rememberExec: (launch: {
    readonly projectId: ProjectId;
    readonly runtimeId: string;
    readonly projectRoot: string;
    readonly execId: string;
    readonly mode: RuntimeStopMode;
  }) => () => void;
  /** Tells the runtime service an exec exited with the runtime's failure code. Never fails. */
  readonly reportExecExit: (input: {
    readonly projectId: ProjectId;
    readonly code: number | null;
    readonly stderr: string;
    readonly markerSeen: boolean;
  }) => Effect.Effect<void>;
}

/** The default is host-only, so layers built without the live one behave exactly as before. */
export const RuntimeSessions = Context.Reference<RuntimeSessionsShape>(
  "t3/projectRuntimes/sessions/RuntimeSessions",
  {
    defaultValue: () => ({
      target: () => Effect.undefined,
      projectTarget: () => Effect.undefined,
      ensureReady: () => Effect.succeed(null),
      sessionKey: () => undefined,
      recordSessionKey: () => {},
      threadRuntime: () => undefined,
      recordThreadRuntime: () => {},
      recordUnsharedHomes: () => {},
      sharesProviderHome: () => true,
      stopInside: () => Effect.void,
      rememberExec: () => () => {},
      reportExecExit: () => Effect.void,
    }),
  },
);

export const make = Effect.gen(function* () {
  const resolver = yield* ProjectRuntimeResolver;
  const projects = yield* ProjectStoreV2;
  const runtimeService = yield* RuntimeService;
  const cleanup = yield* RuntimeExecCleanup;
  const sessionKeys = new Map<ProviderSessionId, string>();
  const threadRuntimes = new Map<ThreadId, ProjectRuntimeTarget>();
  const unsharedHomesByKey = new Map<string, ReadonlySet<string>>();

  const target: RuntimeSessionsShape["target"] = Effect.fn("RuntimeSessions.target")(
    function* (input) {
      const resolution = yield* resolver.resolve({
        projectId: input.projectId,
        workspaceRoot: input.workspaceRoot,
      });
      if (resolution.kind === "host") return undefined;
      if (resolution.kind === "missing") {
        return yield* runtimeService.reportMissing({
          projectId: input.projectId,
          projectRoot: input.workspaceRoot,
          resolution,
        });
      }
      const { runtime, runtimeId } = resolution;
      if (!projectRuntimeRoutes(runtime).agents) return undefined;
      if (!projectRuntimeSupportsDriver(input.driver)) {
        return yield* new RuntimeProviderUnsupportedError({
          providerLabel: (input.driver && PROVIDER_DISPLAY_NAMES[input.driver]) ?? input.instanceId,
          runtimeDisplayName: runtime.displayName,
        });
      }
      const projectTarget: ProjectRuntimeTarget = {
        projectId: input.projectId,
        runtimeId,
        projectRoot: input.workspaceRoot,
        runtime,
      };
      if (input.customHomePath === undefined) return projectTarget;
      const label = INSTANCE_HOME_LABELS[input.driver ?? ""] ?? "claudeHome";
      return { ...projectTarget, instanceHome: { label, hostPath: input.customHomePath } };
    },
  );

  const projectTarget: RuntimeSessionsShape["projectTarget"] = (input) =>
    projects.get(input.projectId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.undefined,
          onSome: (project) => target({ ...input, workspaceRoot: project.workspaceRoot }),
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );

  return RuntimeSessions.of({
    target,
    projectTarget,
    ensureReady: runtimeService.ensureReady,
    sessionKey: (providerSessionId) => sessionKeys.get(providerSessionId),
    recordSessionKey: (providerSessionId, key) => void sessionKeys.set(providerSessionId, key),
    threadRuntime: (threadId) => threadRuntimes.get(threadId),
    sharesProviderHome: (runtime, label) => {
      if (runtime.instanceHome !== undefined) return true;
      const unshared = unsharedHomesByKey.get(sessionKeyOf(runtime));
      return unshared !== undefined && !unshared.has(label);
    },
    recordThreadRuntime: (threadId, runtime) =>
      void (runtime === undefined
        ? threadRuntimes.delete(threadId)
        : threadRuntimes.set(threadId, runtime)),
    recordUnsharedHomes: (key, labels) => void unsharedHomesByKey.set(key, labels),
    stopInside: cleanup.stopInside,
    rememberExec: cleanup.remember,
    reportExecExit: Effect.fn("RuntimeSessions.reportExecExit")((input) =>
      runtimeService.reportExecExit(input).pipe(Effect.ignore),
    ),
  });
});

export const layer = Layer.effect(RuntimeSessions, make);

const INSTANCE_HOME_LABELS: Readonly<
  Record<string, NonNullable<ProjectRuntimeTarget["instanceHome"]>["label"]>
> = { codex: "codexHome", pi: "piSessions" };

const sessionKeyOf = (runtime: ProjectRuntimeTarget | undefined) =>
  runtime === undefined ? HOST_RUNTIME_KEY : runtimeKey(runtime.runtimeId, runtime.projectRoot);

export interface RuntimeStartNotice {
  readonly eventSink: Pick<EventSinkV2Shape, "writeIfRunCurrent">;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly run: OrchestrationV2Run;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly providerThreadId: OrchestrationV2ProviderThread["id"];
}

const writeRuntimeNotice = Effect.fn("RuntimeSessions.writeRuntimeNotice")(function* (
  notice: RuntimeStartNotice,
  content: {
    readonly signal: string;
    readonly title: string;
    readonly message: string;
    readonly level: "info" | "warning";
  },
) {
  const { run, attempt, rootNode, idAllocator } = notice;
  const now = yield* DateTime.now;
  const item: OrchestrationV2TurnItem = {
    id: idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: content.signal }),
    threadId: run.threadId,
    runId: run.id,
    nodeId: rootNode.id,
    providerThreadId: notice.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    // The sink places the item after the run's existing ones.
    ordinal: 0,
    status: "completed",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    title: content.title,
    type: "system_notice",
    message: content.message,
    level: content.level,
  };
  const event = {
    id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
    type: "turn-item.updated",
    threadId: run.threadId,
    runId: run.id,
    nodeId: rootNode.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: item,
  } satisfies OrchestrationV2DomainEvent;
  yield* notice.eventSink.writeIfRunCurrent({
    threadId: run.threadId,
    runId: run.id,
    activeAttemptId: attempt.id,
    expectedStatus: "starting",
    events: [event],
  });
});

export const prepareRuntimeSession = Effect.fn("RuntimeSessions.prepare")(function* (input: {
  readonly runtimeSessions: RuntimeSessionsShape;
  readonly providerSessions: Pick<
    ProviderSessionManagerV2Shape,
    "isLive" | "releaseUnlessBusy" | "otherWorkingThreads"
  >;
  readonly policy: Pick<ProviderAdapterRuntimePolicy, "runtime">;
  readonly projectId: ProjectId;
  readonly providerSessionId: ProviderSessionId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly throughRunOrdinal: number;
  /** Set where a notice can tell the user the provider's default home isn't shared. */
  readonly driver?: ProviderDriverKind;
  readonly notice?: RuntimeStartNotice;
}) {
  const { runtimeSessions, providerSessions, providerSessionId } = input;
  const runtime = input.policy.runtime;
  const key = sessionKeyOf(runtime);
  runtimeSessions.recordThreadRuntime(input.threadId, runtime);
  const recordedKey = runtimeSessions.sessionKey(providerSessionId) ?? HOST_RUNTIME_KEY;
  // A host session that never ran in a runtime needs no check at all.
  if (key === HOST_RUNTIME_KEY && recordedKey === HOST_RUNTIME_KEY) return;
  let live = yield* providerSessions.isLive(providerSessionId);
  if (live && recordedKey !== key) {
    const released = yield* providerSessions
      .releaseUnlessBusy({
        providerSessionId,
        ownProviderThreadIds: [input.providerThreadId],
        throughRunOrdinal: input.throughRunOrdinal,
        keepIf: providerSessions
          .otherWorkingThreads({ providerSessionId, threadId: input.threadId })
          .pipe(Effect.map((threads) => threads.length > 0)),
        reason: "manual_shutdown",
        detail: "The project's Run in setting changed.",
      })
      .pipe(Effect.orElseSucceed(() => true));
    if (!released) {
      return yield* new RuntimeExecFailedError({
        runtimeDisplayName: runtime?.runtime.displayName ?? "The host",
        exitCode: null,
        reason:
          "another thread is still using the agent session from before Run in changed. Wait for that work to finish",
      });
    }
    live = false;
  }
  // A live process in the runtime proves it is up, so warm turns skip the status exec.
  if (live) return;
  runtimeSessions.recordSessionKey(providerSessionId, key);
  if (runtime === undefined) return;
  const { notice, driver } = input;
  const displayName = runtime.runtime.displayName;
  const defaultHome =
    runtime.instanceHome !== undefined
      ? undefined
      : driver === "codex"
        ? ("codexHome" as const)
        : driver === "claudeAgent"
          ? ("claudeHome" as const)
          : undefined;
  const ready = yield* runtimeSessions.ensureReady({
    projectId: input.projectId,
    ...(runtime.instanceHome === undefined ? {} : { extraPaths: [runtime.instanceHome] }),
    ...(defaultHome === undefined ? {} : { defaultHome }),
    onProgress: (event) =>
      notice === undefined || event._tag !== "starting"
        ? Effect.void
        : writeRuntimeNotice(notice, {
            signal: "runtime-start",
            title: "Starting runtime",
            message: `Starting ${displayName}…`,
            level: "info",
          }).pipe(Effect.ignore),
  });
  if (defaultHome !== undefined) {
    runtimeSessions.recordUnsharedHomes(
      key,
      new Set((ready?.pathCheck.unsharedHomes ?? []).map((home) => home.label)),
    );
  }
  if (notice === undefined || driver === undefined) return;
  const mcpUnreachable = ready?.pathCheck.mcpUnreachable;
  if (mcpUnreachable !== undefined) {
    yield* writeRuntimeNotice(notice, {
      signal: "runtime-mcp-unreachable",
      title: "Runtime can't reach T3 Code",
      message: formatMcpUnreachableWarning(displayName, mcpUnreachable.url),
      level: "warning",
    }).pipe(Effect.ignore);
  }
  for (const home of ready?.pathCheck.unsharedHomes ?? []) {
    yield* writeRuntimeNotice(notice, {
      signal: `runtime-unshared-${home.label}`,
      title: "Runtime can't see provider history",
      message: formatUnsharedHomeWarning(
        displayName,
        PROVIDER_DISPLAY_NAMES[driver] ?? driver,
        home,
      ),
      level: "warning",
    }).pipe(Effect.ignore);
  }
});

export const runtimeFailureTitle = (code: string): string => {
  switch (code) {
    case PROJECT_RUNTIME_PROVIDER_UNSUPPORTED_CODE:
      return "Not supported in a runtime";
    case PROJECT_RUNTIME_MISSING_CODE:
      return "Runtime not configured";
    case PROJECT_RUNTIME_START_FAILED_CODE:
      return "Runtime didn't start";
    case PROJECT_RUNTIME_START_NOT_APPROVED_CODE:
      return "Runtime is stopped";
    case PROJECT_RUNTIME_PATH_CHECK_FAILED_CODE:
      return "Runtime is missing a shared folder";
    case PROJECT_RUNTIME_EXEC_FAILED_CODE:
      return "Runtime command failed";
    default:
      return "Runtime problem";
  }
};

export const sharedProviderSessionId = (
  providerInstanceId: ProviderInstanceId,
  runtime: Pick<ProjectRuntimeTarget, "runtimeId" | "projectRoot"> | undefined,
): ProviderSessionId =>
  IdAllocator.derive.providerSession({
    providerInstanceId,
    ...(runtime === undefined
      ? {}
      : { runtime: { runtimeId: runtime.runtimeId, projectRoot: runtime.projectRoot } }),
  });

const isDerivedSharedId = (stored: ProviderSessionId, providerInstanceId: ProviderInstanceId) => {
  const sharedPrefix = IdAllocator.derive.providerSession({ providerInstanceId });
  return stored === sharedPrefix || stored.startsWith(`${sharedPrefix}:`);
};

/** A derived shared id follows the thread's Run in; any other stored id stays. */
export const providerSessionIdForRunIn = (
  stored: ProviderSessionId,
  providerInstanceId: ProviderInstanceId,
  runtime: Pick<ProjectRuntimeTarget, "runtimeId" | "projectRoot"> | undefined,
): ProviderSessionId =>
  isDerivedSharedId(stored, providerInstanceId)
    ? sharedProviderSessionId(providerInstanceId, runtime)
    : stored;

/**
 * Moves a thread to the session of its project's current Run in; any other stored id stays.
 * `fresh` runs only when the stored id is missing or derived, since it can read the project.
 */
export const keepProviderSessionId = <E, R>(
  stored: ProviderSessionId | null | undefined,
  fresh: Effect.Effect<ProviderSessionId, E, R>,
  providerInstanceId: ProviderInstanceId,
): Effect.Effect<ProviderSessionId, E, R> =>
  stored == null || isDerivedSharedId(stored, providerInstanceId) ? fresh : Effect.succeed(stored);

type RuntimeMcpPolicy = Pick<ProviderAdapterRuntimePolicy, "runtime">;

const runtimeMcpEndpoint = (endpoint: string, policy: RuntimeMcpPolicy): string =>
  policy.runtime === undefined ? endpoint : runtimeHostUrl(endpoint, policy.runtime.runtime);

export const withRuntimeMcpEndpoint = (
  mcpSession: McpProviderSessionConfig | undefined,
  policy: RuntimeMcpPolicy,
): McpProviderSessionConfig | undefined => {
  if (mcpSession === undefined || policy.runtime?.runtime.hostAddress === undefined) {
    return mcpSession;
  }
  const { tools } = mcpSession;
  const gatewayPrefix = `${mcpSession.endpoint}/up/`;
  return {
    ...mcpSession,
    endpoint: runtimeMcpEndpoint(mcpSession.endpoint, policy),
    ...(tools === undefined
      ? {}
      : {
          tools: {
            ...tools,
            servers: tools.servers.map((server) =>
              server.transport.type === "http" && server.transport.url.startsWith(gatewayPrefix)
                ? {
                    ...server,
                    transport: {
                      ...server.transport,
                      url: runtimeMcpEndpoint(server.transport.url, policy),
                    },
                  }
                : server,
            ),
          },
        }),
  };
};

/** Paths sent into the runtime are mapped; the same value with no runtime stays as it is. */
export const runtimeCwd = <Cwd extends string | null | undefined>(
  cwd: Cwd,
  runtime: ProjectRuntimeTarget | undefined,
): Cwd =>
  runtime === undefined || cwd == null ? cwd : (toRuntimePath(runtime.runtime.pathMap, cwd) as Cwd);

/** Paths an agent reports from inside the runtime are mapped back to the host. */
export const hostPathFromRuntime = <P extends string | null | undefined>(
  path: P,
  runtime: ProjectRuntimeTarget | undefined,
): P =>
  runtime === undefined || path == null ? path : (toHostPath(runtime.runtime.pathMap, path) as P);
