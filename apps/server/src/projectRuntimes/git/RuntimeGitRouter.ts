import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RUN_IN_HOST,
  type ProjectRuntimeId,
  type ProjectRuntimeTarget,
  type ThreadRunIn,
} from "@t3tools/contracts/projectRuntimes";
import { RuntimeMissingError } from "@t3tools/contracts/projectRuntimeState";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { hasProjectRuntimes, projectRuntimeRoutes } from "@t3tools/shared/projectRuntimes";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { makeFindOwningProject, type OwningProject } from "../../project/owningProject.ts";
import { ProcessRunner } from "../../processRunner.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProjectRuntimeResolver } from "../ProjectRuntimeResolver.ts";
import { RuntimeService } from "../RuntimeService.ts";
import { runtimeKey, stopInsideRuntime, type RuntimeProcessMarker } from "../runtimeExec.ts";
import {
  classifyGitInvocation,
  gitInvocationRunsHooks,
  parseGitInvocation,
  type GitCommandKind,
  type GitHookEvents,
} from "./gitCommandKind.ts";
import { gitTempDirectory } from "./gitTempDirectory.ts";

const NULL_LOCATION_TTL_MS = 60_000;
// A project can be removed or moved and its folder reused without any event reaching the router.
// Ten minutes bounds how long git routes by a stale answer; a lookup is a few reads and one query.
const LOCATION_TTL_MS = 10 * 60_000;
const RESOLUTION_TTL_MS = 60_000;
const LOCATION_CACHE_LIMIT = 2_000;

export class RuntimeGitUnavailableError extends Schema.TaggedError<RuntimeGitUnavailableError>()(
  "RuntimeGitUnavailableError",
  {
    runtimeId: Schema.String,
    runtimeName: Schema.String,
    projectRoot: Schema.String,
    reason: Schema.Literals([
      "stopped",
      "failed",
      "start-failed",
      "start-not-approved",
      "folder-missing",
    ]),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const settings = `${this.runtimeName}'s runtime settings`;
    const detail = this.detail === undefined ? "" : ` ${this.detail.trim()}`;
    switch (this.reason) {
      case "stopped":
        return `Git can't run in ${this.runtimeName} because it is stopped. Start it, or change how git runs while it is stopped in ${settings}.${detail}`;
      case "failed":
        return `Git can't run in ${this.runtimeName} because the runtime itself failed. Check ${settings}, then try again.${detail}`;
      case "start-failed":
        return `Git can't run in ${this.runtimeName} because it could not be started. Check ${settings}, then try again.${detail}`;
      case "start-not-approved":
        return `Git can't run in ${this.runtimeName} because it is stopped. Start it or send a message in one of the project's threads, then try again.`;
      case "folder-missing":
        return `Git can't run in ${this.runtimeName} because the folder ${this.detail ?? this.projectRoot} doesn't exist inside the runtime. Check the runtime's mounts or path map.`;
    }
  }
}

export interface RoutedGitPlan {
  readonly _tag: "routed";
  readonly target: ProjectRuntimeTarget;
  readonly kind: GitCommandKind;
  readonly subcommand: string | undefined;
  readonly effectiveDirectory: string;
  readonly gitWhenStopped: "start" | "host" | "fail";
  readonly fallback: "none" | "start";
  readonly background: boolean;
}

export type GitRoutePlan =
  | { readonly _tag: "host"; readonly fallback: "none" | "host" }
  | RoutedGitPlan;

export interface RuntimeGitFailure {
  /** What a read-only call does next; a mutating call always fails. */
  readonly fallback: "host" | "start" | "fail";
  readonly error: RuntimeGitUnavailableError;
}

export interface RoutedGitProject {
  readonly projectRoot: string;
  readonly runtimeId: ProjectRuntimeId;
  readonly runtimeName: string;
  readonly gitCommonDir: string;
}

export interface GitRuntimeRouter {
  /**
   * False for a read-only call while no runtime is configured, so those spawns can skip the
   * router without tracing. A mutating call still needs it to refuse a missing runtime.
   */
  readonly active: (args: ReadonlyArray<string>, cwd: string | undefined) => boolean;
  readonly plan: (input: {
    readonly args: ReadonlyArray<string>;
    readonly cwd: string | undefined;
  }) => Effect.Effect<GitRoutePlan, RuntimeGitUnavailableError | RuntimeMissingError>;
  /** Only for an exit before the marker; later exits are the command's own. */
  readonly runtimeFailed: (
    plan: RoutedGitPlan,
    exit: { readonly code: number | null; readonly stderr: string },
  ) => Effect.Effect<RuntimeGitFailure>;
  readonly restart: (plan: RoutedGitPlan) => Effect.Effect<void, RuntimeGitUnavailableError>;
  readonly stop: (
    target: ProjectRuntimeTarget,
    marker: RuntimeProcessMarker,
  ) => Effect.Effect<void>;
  readonly routedProject: (cwd: string) => Effect.Effect<RoutedGitProject | undefined>;
  /** Whether a read-only git call in `cwd` would run in the runtime now, starting nothing. */
  readonly routesReadsToRuntime: (cwd: string) => Effect.Effect<boolean>;
  /**
   * A folder both the host and the runtime see, next to the repository's own data, for git temp
   * files that would otherwise sit in a host-only folder.
   */
  readonly tempDirectory: (cwd: string) => Effect.Effect<string | undefined>;
  /** True when `cwd` is a routed project whose runtime is not running. */
  readonly backgroundBlocked: (cwd: string) => Effect.Effect<boolean>;
  /**
   * Where git runs for `cwd` now: "host", the runtime's key, or `undefined` for a routed project
   * whose reads currently go to the host, so nothing is cached for it.
   */
  readonly versionKey: (cwd: string) => Effect.Effect<string | undefined>;
  /** Why an automatic start would be refused, for a routed project whose runtime is not running. */
  readonly startRefusal: (cwd: string) => Effect.Effect<
    | {
        readonly runtimeName: string;
        readonly reason: "start-not-approved" | "stopped";
      }
    | undefined
  >;
  /** The runtime a `git worktree add` in `cwd` would run in, started if need be. */
  readonly worktreeLayoutTarget: (
    cwd: string,
  ) => Effect.Effect<ProjectRuntimeTarget | undefined, RuntimeGitUnavailableError>;
}

/**
 * The layers that spawn git are built before the services that know about runtimes, so the
 * router is installed here once it exists. Until then all git runs on the host.
 */
export const GitRuntimeRouterSlot = Context.Reference<{ current: GitRuntimeRouter | undefined }>(
  "t3/projectRuntimes/git/GitRuntimeRouterSlot",
  { defaultValue: () => ({ current: undefined }) },
);

/** Git for this call runs on the host, as for a host thread, even for a project that runs git in a runtime. */
export const GitOnHost = Context.Reference<boolean>("t3/projectRuntimes/git/GitOnHost", {
  defaultValue: () => false,
});

/** Always sets `GitOnHost`, so a host caller's value never leaks into a project-placed thread. */
export const withThreadGitPlacement =
  (thread: { readonly runIn?: ThreadRunIn | undefined } | null | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    effect.pipe(Effect.provideService(GitOnHost, thread?.runIn === RUN_IN_HOST));

/** Places git by the stored thread; `fallback`, a new thread's launch request, applies when none is stored. */
export const withStoredThreadGitPlacement =
  <E1, R1>(
    getThreadShell: (
      threadId: ThreadId,
    ) => Effect.Effect<{ readonly runIn?: ThreadRunIn | undefined } | null, E1, R1>,
    threadId: ThreadId | undefined,
    fallback?: { readonly runIn?: ThreadRunIn | undefined },
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | E1, R | R1> =>
    threadId === undefined
      ? withThreadGitPlacement(fallback)(effect)
      : Effect.flatMap(getThreadShell(threadId), (shell) =>
          withThreadGitPlacement(shell ?? fallback)(effect),
        );

/** Git no person is waiting on: it never starts a runtime. */
export const BackgroundGit = Context.Reference<boolean>("t3/projectRuntimes/git/BackgroundGit", {
  defaultValue: () => false,
});

/** The call writes only scratch files, such as a temp index, so it is routed as read-only. */
export const ScratchGit = Context.Reference<boolean>("t3/projectRuntimes/git/ScratchGit", {
  defaultValue: () => false,
});

/** Routes and classifies a call like these args, for a read that guards a command still to run. */
export const GitRoutedLike = Context.Reference<ReadonlyArray<string> | undefined>(
  "t3/projectRuntimes/git/GitRoutedLike",
  { defaultValue: () => undefined },
);

export const unavailableError = (
  target: Pick<ProjectRuntimeTarget, "runtimeId" | "runtime" | "projectRoot">,
  reason: RuntimeGitUnavailableError["reason"],
  detail?: string,
) =>
  new RuntimeGitUnavailableError({
    runtimeId: target.runtimeId,
    runtimeName: target.runtime.displayName,
    projectRoot: target.projectRoot,
    reason,
    ...(detail === undefined ? {} : { detail }),
  });

const GIT_BOOLEANS: ReadonlySet<string> = new Set([
  "true",
  "false",
  "yes",
  "no",
  "on",
  "off",
  "1",
  "0",
]);

const parseHookConfig = (text: string) => {
  let section: string | undefined;
  let hooksPath: string | undefined;
  let fsmonitor: string | undefined;
  const events: Array<string> = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"[^"]*")?\s*\]/.exec(line);
    if (header !== null) {
      section = header[1]!.toLowerCase();
      continue;
    }
    const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);
    if (entry === null) continue;
    const key = entry[1]!.toLowerCase();
    const value = entry[2]!.trim().replace(/^"(.*)"$/, "$1");
    if (section === "core" && key === "hookspath") hooksPath = value;
    if (section === "core" && key === "fsmonitor") fsmonitor = value;
    if (section === "hook" && key === "event") events.push(value);
  }
  return { hooksPath, fsmonitor, events };
};

const isRuntimeGitUnavailable = Schema.is(RuntimeGitUnavailableError);
const isRuntimeMissing = Schema.is(RuntimeMissingError);

/** Walks the `.cause` chain of a failed spawn for the runtime's own message. */
export const runtimeGitFailureDetail = (cause: unknown): string | undefined => {
  let current: unknown = cause;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth++) {
    if (isRuntimeGitUnavailable(current) || isRuntimeMissing(current)) return current.message;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
};

interface LocationEntry {
  readonly location: OwningProject | undefined;
  readonly expiresAt: number;
}

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettingsService;
  const findOwningProject = yield* makeFindOwningProject;
  const runtimes = yield* RuntimeService;
  const resolver = yield* ProjectRuntimeResolver;
  const runner = yield* ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  let settings: ServerSettings;
  const resolutions = new Map<
    ProjectId,
    {
      readonly settings: ServerSettings;
      readonly at: number;
      readonly resolution: Effect.Success<ReturnType<ProjectRuntimeResolver["Service"]["resolve"]>>;
    }
  >();
  const changes = yield* settingsService.subscribeChanges;
  settings = yield* settingsService.getSettings.pipe(Effect.orDie);
  yield* changes.pipe(
    Stream.runForEach((next) =>
      Effect.sync(() => {
        settings = next;
        resolutions.clear();
      }),
    ),
    Effect.forkScoped,
  );

  const hasRuntimes = () => hasProjectRuntimes(settings.runtimes);

  const locations = new Map<string, LocationEntry>();
  const remember = (directory: string, entry: LocationEntry) => {
    locations.delete(directory);
    locations.set(directory, entry);
    if (locations.size > LOCATION_CACHE_LIMIT) {
      locations.delete(locations.keys().next().value!);
    }
  };

  const locate = Effect.fnUntraced(function* (directory: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = locations.get(directory);
    if (cached !== undefined && cached.expiresAt > now) return cached.location;
    const location = yield* findOwningProject(directory);
    remember(directory, {
      location,
      expiresAt: now + (location === undefined ? NULL_LOCATION_TTL_MS : LOCATION_TTL_MS),
    });
    return location;
  });

  const resolveRunIn = Effect.fnUntraced(function* (location: OwningProject) {
    const now = yield* Clock.currentTimeMillis;
    const cached = resolutions.get(location.projectId);
    if (
      cached !== undefined &&
      cached.settings === settings &&
      now - cached.at < RESOLUTION_TTL_MS
    ) {
      return cached.resolution;
    }
    const resolution = yield* resolver.resolve({
      projectId: location.projectId,
      workspaceRoot: location.workspaceRoot,
    });
    resolutions.set(location.projectId, { settings, at: now, resolution });
    return resolution;
  });

  const routedFor = (
    location: OwningProject,
    resolution: Effect.Success<ReturnType<typeof resolveRunIn>>,
  ) => {
    if (resolution.kind !== "runtime") return undefined;
    const routes = projectRuntimeRoutes(resolution.runtime);
    if (routes.git === "none") return undefined;
    return {
      location,
      routes,
      target: {
        projectId: location.projectId,
        projectRoot: location.workspaceRoot,
        runtimeId: resolution.runtimeId,
        runtime: resolution.runtime,
      } satisfies ProjectRuntimeTarget,
    };
  };

  const resolveRoutedProject = Effect.fnUntraced(function* (directory: string) {
    if (!hasRuntimes()) return undefined;
    const location = yield* locate(directory);
    if (location === undefined) return undefined;
    return routedFor(location, yield* resolveRunIn(location));
  });

  const runtimeState = (target: ProjectRuntimeTarget) =>
    runtimes.runState(target.runtimeId, target.projectRoot);

  const hookEventCache = new Map<
    string,
    { readonly events: GitHookEvents; readonly expiresAt: number }
  >();

  const isFile = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );

  // Reads files only, never git: global and system config are not read.
  const hookEvents = Effect.fnUntraced(function* (location: OwningProject, projectRoot: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = hookEventCache.get(location.gitCommonDir);
    if (cached !== undefined && cached.expiresAt > now) return cached.events;
    const text = yield* fs
      .readFileString(path.join(location.gitCommonDir, "config"))
      .pipe(Effect.orElseSucceed(() => ""));
    const config = parseHookConfig(text);
    const hooksDirectory =
      config.hooksPath === undefined || config.hooksPath === ""
        ? path.join(location.gitCommonDir, "hooks")
        : path.resolve(projectRoot, config.hooksPath);
    const hasHook = (name: string) =>
      config.events.includes(name) ? Effect.succeed(true) : isFile(path.join(hooksDirectory, name));
    const events: GitHookEvents = {
      refUpdates: yield* hasHook("reference-transaction"),
      indexWrites: yield* hasHook("post-index-change"),
      fsmonitor:
        config.fsmonitor !== undefined &&
        config.fsmonitor !== "" &&
        !GIT_BOOLEANS.has(config.fsmonitor.toLowerCase()),
    };
    hookEventCache.set(location.gitCommonDir, { events, expiresAt: now + RESOLUTION_TTL_MS });
    return events;
  });

  const startsInFlight = new Set<string>();

  const ensureStarted = Effect.fn("RuntimeGitRouter.ensureStarted")(function* (
    target: ProjectRuntimeTarget,
    subcommand: string | undefined,
  ) {
    const key = runtimeKey(target.runtimeId, target.projectRoot);
    // Git passes no thread notice: a start it causes reaches clients only through the state push.
    const ensure = runtimes.ensureReady({ projectId: target.projectId }).pipe(
      Effect.asVoid,
      Effect.mapError((error) =>
        error._tag === "RuntimeStartNotApprovedError"
          ? unavailableError(
              target,
              error.reason === "stopped-by-person" || error.reason === "stopped-by-agent"
                ? "stopped"
                : "start-not-approved",
            )
          : unavailableError(target, "start-failed", error.message),
      ),
    );
    if (startsInFlight.has(key)) return yield* ensure;
    startsInFlight.add(key);
    return yield* Effect.gen(function* () {
      if ((yield* runtimeState(target)) !== "running") {
        yield* Effect.logInfo("Starting a runtime for git").pipe(
          Effect.annotateLogs({
            runtimeId: target.runtimeId,
            runtimeName: target.runtime.displayName,
            projectRoot: target.projectRoot,
            gitSubcommand: subcommand ?? "",
          }),
        );
      }
      return yield* ensure;
    }).pipe(Effect.ensuring(Effect.sync(() => startsInFlight.delete(key))));
  });

  const HOST_UNCHANGED: GitRoutePlan = { _tag: "host", fallback: "none" };

  const plan: GitRuntimeRouter["plan"] = Effect.fn("RuntimeGitRouter.plan")(function* ({
    args,
    cwd,
  }) {
    const invocation = parseGitInvocation(args, cwd);
    const routedLike = yield* GitRoutedLike;
    const effectiveArgs = routedLike ?? args;
    const effectiveInvocation =
      routedLike === undefined ? invocation : parseGitInvocation(routedLike, cwd);
    const background = yield* BackgroundGit;
    const kind = (yield* ScratchGit) ? "read-only" : classifyGitInvocation(effectiveInvocation);
    // Read-only git with no runtimes must not touch the project store or the filesystem.
    if (!hasRuntimes() && kind !== "mutating") return HOST_UNCHANGED;
    const location = yield* locate(invocation.effectiveDirectory);
    if (location === undefined) return HOST_UNCHANGED;
    const resolution = yield* resolveRunIn(location);
    if (resolution.kind === "missing") {
      if (kind !== "mutating") return { _tag: "host", fallback: "host" } as const;
      return yield* runtimes.reportMissing({
        projectId: location.projectId,
        projectRoot: location.workspaceRoot,
        resolution,
      });
    }
    const resolved = routedFor(location, resolution);
    if (resolved === undefined) return HOST_UNCHANGED;
    const { target, routes } = resolved;
    if (
      routes.git === "hooks" &&
      !gitInvocationRunsHooks(
        effectiveInvocation,
        effectiveArgs,
        yield* hookEvents(location, target.projectRoot),
      )
    ) {
      return HOST_UNCHANGED;
    }
    const routed = (fallback: "none" | "start"): RoutedGitPlan => ({
      _tag: "routed",
      target,
      kind,
      subcommand: invocation.subcommand,
      effectiveDirectory: invocation.effectiveDirectory,
      gitWhenStopped: routes.gitWhenStopped,
      fallback,
      background,
    });
    if (kind === "mutating") {
      if (invocation.subcommand === "worktree") {
        yield* runtimes.reportWorktreeChange(target.projectId);
      }
      if (background) {
        if ((yield* runtimeState(target)) !== "running") {
          return yield* unavailableError(target, "stopped");
        }
        return routed("none");
      }
      yield* ensureStarted(target, invocation.subcommand);
      return routed("none");
    }
    if ((yield* runtimeState(target)) === "running") return routed("none");
    switch (routes.gitWhenStopped) {
      case "host":
        return { _tag: "host", fallback: "host" } as const;
      case "start":
        if (background) return { _tag: "host", fallback: "host" } as const;
        return yield* ensureStarted(target, invocation.subcommand).pipe(
          Effect.as(routed("start")),
          Effect.catchIf(
            (error) => error.reason === "stopped",
            () => Effect.succeed({ _tag: "host", fallback: "host" } as const),
          ),
        );
      case "fail":
        return yield* unavailableError(target, "stopped");
    }
  });

  const runtimeFailed: GitRuntimeRouter["runtimeFailed"] = Effect.fn(
    "RuntimeGitRouter.runtimeFailed",
  )(function* (routedPlan, { code, stderr }) {
    const { target } = routedPlan;
    const detail = yield* runtimes
      .reportExecExit({ projectId: target.projectId, code, stderr, markerSeen: false })
      .pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
    return {
      fallback:
        routedPlan.kind === "mutating"
          ? "fail"
          : routedPlan.background && routedPlan.gitWhenStopped === "start"
            ? "host"
            : routedPlan.gitWhenStopped,
      error: unavailableError(target, "failed", detail),
    };
  });

  const restart: GitRuntimeRouter["restart"] = (routedPlan) =>
    ensureStarted(routedPlan.target, routedPlan.subcommand);

  const stop: GitRuntimeRouter["stop"] = (target, marker) =>
    stopInsideRuntime({ runtime: target.runtime, projectRoot: target.projectRoot, marker }).pipe(
      Effect.provideService(ProcessRunner, runner),
      Effect.ignore,
    );

  const routedProject: GitRuntimeRouter["routedProject"] = Effect.fn(
    "RuntimeGitRouter.routedProject",
  )(function* (cwd) {
    const resolved = yield* resolveRoutedProject(cwd);
    if (resolved === undefined) return undefined;
    return {
      projectRoot: resolved.target.projectRoot,
      runtimeId: resolved.target.runtimeId,
      runtimeName: resolved.target.runtime.displayName,
      gitCommonDir: resolved.location.gitCommonDir,
    };
  });

  const routesReadsToRuntime: GitRuntimeRouter["routesReadsToRuntime"] = Effect.fn(
    "RuntimeGitRouter.routesReadsToRuntime",
  )(function* (cwd) {
    const resolved = yield* resolveRoutedProject(cwd);
    if (resolved === undefined || resolved.routes.git !== "all") return false;
    return (
      resolved.routes.gitWhenStopped !== "host" ||
      (yield* runtimeState(resolved.target)) === "running"
    );
  });

  const tempDirectory: GitRuntimeRouter["tempDirectory"] = Effect.fn(
    "RuntimeGitRouter.tempDirectory",
  )(function* (cwd) {
    const project = yield* routedProject(cwd);
    if (project === undefined) return undefined;
    const directory = gitTempDirectory(path, project.gitCommonDir);
    return yield* fs.makeDirectory(directory, { recursive: true }).pipe(
      Effect.as(directory),
      Effect.orElseSucceed(() => undefined),
    );
  });

  const backgroundBlocked: GitRuntimeRouter["backgroundBlocked"] = Effect.fn(
    "RuntimeGitRouter.backgroundBlocked",
  )(function* (cwd) {
    const resolved = yield* resolveRoutedProject(cwd);
    return resolved !== undefined && (yield* runtimeState(resolved.target)) !== "running";
  });

  const versionKey: GitRuntimeRouter["versionKey"] = Effect.fn("RuntimeGitRouter.versionKey")(
    function* (cwd) {
      const resolved = yield* resolveRoutedProject(cwd);
      if (resolved === undefined) return "host";
      return (yield* routesReadsToRuntime(cwd))
        ? runtimeKey(resolved.target.runtimeId, resolved.target.projectRoot)
        : undefined;
    },
  );

  const startRefusal: GitRuntimeRouter["startRefusal"] = Effect.fn("RuntimeGitRouter.startRefusal")(
    function* (cwd) {
      const resolved = yield* resolveRoutedProject(cwd);
      if (resolved === undefined || (yield* runtimeState(resolved.target)) === "running") {
        return undefined;
      }
      const reason = yield* runtimes.startBlocker(resolved.target.projectId);
      return reason === undefined
        ? undefined
        : { runtimeName: resolved.target.runtime.displayName, reason };
    },
  );

  const worktreeLayoutTarget: GitRuntimeRouter["worktreeLayoutTarget"] = Effect.fn(
    "RuntimeGitRouter.worktreeLayoutTarget",
  )(function* (cwd) {
    const resolved = yield* resolveRoutedProject(cwd);
    if (resolved === undefined) return undefined;
    yield* runtimes.reportWorktreeChange(resolved.target.projectId);
    yield* ensureStarted(resolved.target, "worktree");
    return resolved.target;
  });

  return {
    active: (args, cwd) =>
      hasRuntimes() || classifyGitInvocation(parseGitInvocation(args, cwd)) === "mutating",
    plan,
    runtimeFailed,
    restart,
    stop,
    routedProject,
    routesReadsToRuntime,
    tempDirectory,
    backgroundBlocked,
    versionKey,
    startRefusal,
    worktreeLayoutTarget,
  } satisfies GitRuntimeRouter;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* make;
    const slot = yield* GitRuntimeRouterSlot;
    slot.current = router;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (slot.current === router) slot.current = undefined;
      }),
    );
  }),
);

/**
 * Adds no service requirement: the installed router, or undefined when none is installed or the
 * call runs with `GitOnHost`. Untraced because it runs on every git spawn.
 */
export const runtimeGitRouter = Effect.gen(function* () {
  if (yield* GitOnHost) return undefined;
  return (yield* GitRuntimeRouterSlot).current;
});

/** Adds no service requirement: it reads the installed router, or answers `undefined` for the host. */
export const runtimeGitTempDirectory = Effect.fn("RuntimeGitRouter.tempDirectory")(function* (
  cwd: string,
) {
  const router = yield* runtimeGitRouter;
  return router === undefined ? undefined : yield* router.tempDirectory(cwd);
});

/** Adds no service requirement: false when no router is installed. */
export const runsGitInRuntime = Effect.fn("RuntimeGitRouter.runsGitInRuntime")(function* (
  cwd: string,
) {
  const router = yield* runtimeGitRouter;
  return router !== undefined && (yield* router.routesReadsToRuntime(cwd));
});

/** Adds no service requirement: false when no router is installed or no runtime is configured. */
export const runtimeGitSkipsBackground = Effect.fn("RuntimeGitRouter.skipsBackground")(function* (
  cwd: string,
) {
  const router = yield* runtimeGitRouter;
  return (
    router !== undefined && router.active(["status"], cwd) && (yield* router.backgroundBlocked(cwd))
  );
});

/** Adds no service requirement: "host" when no router is installed or no runtime is configured. */
export const runtimeGitVersionKey = Effect.fn("RuntimeGitRouter.versionKey")(function* (
  cwd: string,
) {
  const router = yield* runtimeGitRouter;
  if (router === undefined || !router.active(["status"], cwd)) return "host";
  return yield* router.versionKey(cwd);
});

/** Adds no service requirement: undefined when no router is installed. */
export const runtimeGitStartRefusal = Effect.fn("RuntimeGitRouter.startRefusal")(function* (
  cwd: string,
) {
  const router = yield* runtimeGitRouter;
  return router === undefined ? undefined : yield* router.startRefusal(cwd);
});

/** Adds no service requirement: undefined when no router is installed. */
export const runtimeForWorktreeLayout = Effect.fn("RuntimeGitRouter.worktreeLayoutTarget")(
  function* (cwd: string) {
    const router = yield* runtimeGitRouter;
    return router === undefined ? undefined : yield* router.worktreeLayoutTarget(cwd);
  },
);
